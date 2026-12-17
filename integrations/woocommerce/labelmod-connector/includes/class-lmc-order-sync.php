<?php
/**
 * ارسال سفارش به لیبل مد.
 *
 * ── چه وقت فرستاده می‌شود ───────────────────────────────────────────
 *
 * فقط وقتی **پول واقعاً گرفته شده**: رویداد `payment_complete` ووکامرس
 * و وضعیت فعلی `processing` یا `completed`.
 * سفارش `pending` و `on-hold` فرستاده نمی‌شود، چون فاکتور در آن سامانه
 * کالا را همان لحظه از انبار خارج می‌کند — سفارشی که هرگز پرداخت نشود،
 * موجودی را می‌خورد و کسی هم نمی‌فهمد چرا.
 *
 * پرداخت موفق یک کار بازیابی ماندگار می‌سازد و اولین ارسال همان سفارش را همان‌جا انجام می‌دهد.
 * رسیدگی به قطع ارتباط و تلاش‌های بعدی بر عهدهٔ صف است.
 *
 * ── تکرار، و چرا نگرانش نیستیم ──────────────────────────────────────
 *
 * سرور `externalId` را کلید Idempotency می‌گیرد. یعنی ارسال دوباره —
 * از Retry، از تغییر وضعیت، از فشار دستی دکمه — فاکتور دوم نمی‌سازد و
 * همان فاکتور اول را برمی‌گرداند. این افزونه هم `_lmc_invoice_id` را
 * روی سفارش می‌گذارد و اگر باشد، دیگر نمی‌فرستد. **دو لایه، و لایه
 * سرور همان است که اهمیت دارد** — چون متای وردپرس می‌تواند در
 * مهاجرت یا بازیابی بکاپ گم شود.
 */

if (!defined('ABSPATH')) {
    exit;
}

class LMC_Order_Sync
{
    const META_INVOICE  = '_lmc_invoice_id';
    const META_NUMBER   = '_lmc_invoice_number';
    const META_ATTEMPTS = '_lmc_attempts';
    const META_ERROR    = '_lmc_last_error';
    const META_ERROR_CODE = '_lmc_last_error_code';
    const META_STOPPED  = '_lmc_order_stopped';
    const META_PAID     = '_lmc_payment_complete';
    const META_PAID_AT_MS = '_lmc_paid_at_ms';
    private static $payment_started = [];
    private static $gateway_reference = [];

    const META_DELIVERED = '_lmc_cod_delivered';
    const META_PAYLOAD  = '_lmc_order_payload';
    const META_LINES    = '_lmc_order_line_map';

    /** سقف تلاش. بعد از این، سفارش دست انسان است نه صف. */
    const MAX_ATTEMPTS = 6;

    public static function init(): void
    {
        add_action('woocommerce_pre_payment_complete', static function ($id, $reference = '') {
            self::$gateway_reference[(int) $id] = (string) $reference;
            self::$payment_started[(int) $id] = (int) round(microtime(true) * 1000);
        }, 1, 2);
        foreach (['processing', 'completed'] as $status) {
            add_action('woocommerce_order_status_' . $status, [__CLASS__, 'after_gateway_stock'], 12, 2);
        }
        add_action('woocommerce_payment_complete', [__CLASS__, 'dispatch_paid_order'], 1);
        add_action('woocommerce_order_status_changed', [__CLASS__, 'resume_confirmed_order']);
        add_action(LMC_ORDER_EVENT, [__CLASS__, 'send']);

        add_action('add_meta_boxes', [__CLASS__, 'meta_box']);
        add_action('admin_post_lmc_resend', [__CLASS__, 'handle_resend']);
        add_action('admin_post_lmc_confirm_payment', [__CLASS__, 'handle_confirm_payment']);
    }

    /** Woo has persisted the payment and run its stock and reservation hooks at priorities 10/11.
     * A manual status edit can also set date_paid. Only use the early path inside the
     * gateway's own payment_complete -> save call for this exact order object.
     */
    public static function after_gateway_stock($id, WC_Order $order): void
    {
        $reference = self::$gateway_reference[(int) $id] ?? '';
        if ($reference === '' || $reference !== $order->get_transaction_id('edit')
            || !$order->get_date_paid('edit') || $order->get_payment_method() === 'cod') {
            return;
        }
        $stack = debug_backtrace(DEBUG_BACKTRACE_PROVIDE_OBJECT | DEBUG_BACKTRACE_IGNORE_ARGS, 16);
        foreach ($stack as $index => $frame) {
            if (($frame['object'] ?? null) !== $order || $frame['function'] !== 'save') {
                continue;
            }
            $caller = $stack[$index + 1] ?? [];
            if (($caller['object'] ?? null) === $order && $caller['function'] === 'payment_complete'
                && $caller['class'] === 'WC_Order') {
                unset(self::$gateway_reference[(int) $id]);
                self::dispatch_paid_order($id);
            }
            return;
        }
    }

    /** Woo has saved payment before calling this hook. Persist recovery work before any HTTP. */
    public static function dispatch_paid_order($order_id): void
    {
        $order_id = (int) $order_id;
        $dispatch_ms = (int) round(microtime(true) * 1000);
        $start = hrtime(true);
        if (!self::payment_complete($order_id)) {
            return;
        }
        $queued = hrtime(true);
        $lock = LMC_Queue::try_exclusive(LMC_ORDER_EVENT, [$order_id]);
        if ($lock === null) {
            return;
        }
        try {
            // The worker may have completed or scheduled backoff while we acquired the lock.
            $phases = [
                'ثبت پرداخت و صف بازیابی' => ($queued - $start) / 1e6,
                'گرفتن قفل ارسال' => (hrtime(true) - $queued) / 1e6,
            ];
            if (isset(self::$payment_started[$order_id])) {
                $phases['از رویداد پرداخت تا ارسال'] = max(0, $dispatch_ms - self::$payment_started[$order_id]);
            }
            self::deliver($order_id, microtime(true) + 2.0, $phases);
        } catch (Throwable $error) {
            lmc_log(sprintf('ارسال فوری سفارش %d کامل نشد؛ پیگیری از صف بازیابی.', $order_id));
        } finally {
            LMC_Queue::release($lock);
        }
    }

    /** Return true for the first paid callback once a durable recovery job exists. */
    public static function payment_complete($order_id): bool
    {
        $order_id = (int) $order_id;
        if ($order_id <= 0) {
            return false;
        }
        $order = wc_get_order($order_id);
        if (!$order || $order->get_meta(self::META_INVOICE) !== '') {
            return false;
        }

        // خود status برای اثبات پرداخت کافی نیست: پرداخت در محل هم
        // پیش از دریافت پول وارد processing می‌شود. این نشان فقط از
        // رویداد موفق پرداخت ووکامرس نوشته می‌شود.
        $first = $order->get_meta(self::META_PAID) !== 'yes';
        if ($first) {
            $order->update_meta_data(self::META_PAID, 'yes');
            $order->update_meta_data(self::META_PAID_AT_MS, self::$payment_started[$order_id] ?? (int) round(microtime(true) * 1000));
            $order->save();
        }

        // تکرار اعلان پرداخت، تصمیم ارسال دستی نیست. صف موجود مسئول backoff است؛
        // خطای دائمی یا پایان سقف تلاش با webhook تکراری دوباره باز نمی‌شود.
        if ($order->get_meta(self::META_STOPPED) === 'yes'
            || $order->get_meta(self::META_ERROR) !== ''
            || (int) $order->get_meta(self::META_ATTEMPTS) >= self::MAX_ATTEMPTS) {
            return false;
        }

        return LMC_Queue::enqueue(LMC_ORDER_EVENT, [$order_id]) && $first;
    }

    /** بازیابی پرداخت تأییدشده‌ای که هنگام اجرای صف هنوز وضعیت مجاز نداشت. */
    public static function resume_confirmed_order($order_id): void
    {
        $order_id = (int) $order_id;
        $order = $order_id > 0 ? wc_get_order($order_id) : false;
        // تحویل و وصول دو شاهد مستقل‌اند. تحویل را پیش از اجرای صف حفظ می‌کنیم
        // تا مرجوعی کاملِ بعدی، سفارش تحویل‌شده را پیش از ارسال اصلی متوقف نکند.
        // وضعیت refunded به‌تنهایی هرگز شاهد تحویل یا دریافت وجه نیست.
        if ($order && $order->has_status('completed')
            && ($order->get_payment_method() === 'cod' || is_array($order->get_meta('_lmc_reservation_payload')))
            && $order->get_meta(self::META_DELIVERED) !== 'yes') {
            $order->update_meta_data(self::META_DELIVERED, 'yes');
            $order->save();
        }
        // تغییر وضعیت دریافت وجه را اثبات نمی‌کند و توقف ناشی از خطا یا
        // سقف تلاش را دور نمی‌زند؛ فقط کار اجراشده هنگام on-hold جبران می‌شود.
        if (!$order || !self::is_eligible($order)
            || $order->get_meta(self::META_INVOICE) !== ''
            || $order->get_meta(self::META_STOPPED) === 'yes'
            || $order->get_meta(self::META_ERROR) !== ''
            || (int) $order->get_meta(self::META_ATTEMPTS) > 0) {
            return;
        }
        LMC_Queue::enqueue(LMC_ORDER_EVENT, [$order_id]);
    }

    /**
     * ورودی Handler از هر مسیری (اجرای Action Scheduler، رویداد WP-Cron، ارسال دستی): زیر قفل اجرای
     * همان کار (`LMC_Queue::exclusive`)، پس دو ارسالِ یک کار هرگز هم‌زمان HTTP نمی‌زنند.
     */
    public static function send($id): void
    {
        $lock = LMC_Queue::exclusive(LMC_ORDER_EVENT, [(int) $id]);
        if ($lock === null) {
            return;
        }
        try {
            self::deliver((int) $id);
        } finally {
            LMC_Queue::release($lock);
        }
    }

    /** ارسال واقعی — فقط زیر قفل اجرا (از `send`). */
    private static function deliver($order_id, ?float $deadline = null, array $phases = []): void
    {
        $prepare = hrtime(true);
        $epoch    = LMC_Stock_Ledger::epoch();
        $order_id = (int) $order_id;
        $order    = wc_get_order($order_id);
        if (!$order) {
            return;
        }
        // A duplicate payment callback may queue work while another worker is
        // awaiting HTTP. Every worker must enforce the persisted stop decision.
        if ($order->get_meta(self::META_INVOICE) !== '' || !self::is_eligible($order)
            || ($deadline !== null && ($order->get_meta(self::META_ERROR) !== '' || (int) $order->get_meta(self::META_ATTEMPTS) > 0))
            || $order->get_meta(self::META_STOPPED) === 'yes'
            || (int) $order->get_meta(self::META_ATTEMPTS) >= self::MAX_ATTEMPTS) {
            return;
        }

        if ($order->get_payment_method() === 'cod' && self::to_rial($order->get_total()) > 0
            && !isset(self::parse_map((string) lmc_setting('payment_map'))['cod'])) {
            self::fail($order, new WP_Error('lmc_cod_payment_map', 'روش دریافت واقعی پرداخت در محل مشخص نیست؛ در تنظیمات اتصال، نگاشت cod را به روش دریافت صحیح تعیین کنید.'), false);
            return;
        }

        $payload = self::snapshot($order);
        if (is_wp_error($payload)) {
            self::fail($order, $payload, false);
            return;
        }
        // A scheduled retry must honour the same authorization as a manual request.
        $checkout = $order->get_meta('_lmc_checkout_hold');
        if (is_array($checkout) || $order->get_payment_method() === 'lmc_credit' || ($payload['paymentMethod'] ?? '') === 'store_credit') {
            if ((!is_array($checkout) && $order->get_payment_method() !== 'lmc_credit') || ($payload['paymentMethod'] ?? '') !== 'store_credit'
                || self::build_payload($order) !== $payload) {
                self::fail($order, new WP_Error('lmc_credit_changed', 'سفارش پس از درخواست اعتبار تغییر کرده است. وضعیت فاکتور حسابداری را بررسی کنید.'), false);
                return;
            }
        }
        if (($payload['paymentMethod'] ?? '') === 'shopino' && $order->get_payment_method() !== 'shopino') {
            self::fail($order, new WP_Error('lmc_shopino_method', 'روش دریافت سفارش با حساب شاپینو تطبیق ندارد.'), false);
            return;
        }
        if ($order->get_payment_method() === 'cod' && self::to_rial($order->get_total()) > 0
            && ($payload['paymentMethod'] ?? '') !== self::map_payment_method($order)) {
            self::fail($order, new WP_Error('lmc_cod_payment_snapshot', 'روش دریافت با تصویر ثبت‌شده سفارش متفاوت است؛ پیش از ارسال، تطبیق دستی لازم است.'), false);
            return;
        }

        if ($order->get_payment_method() === 'cod' || is_array($order->get_meta('_lmc_reservation_payload'))) {
            // تحویل و دریافت وجه دو شرط مستقل‌اند؛ وضعیت completed مدرک پول نیست.
            $payload['codDelivered'] = true;
        }

        $timings = [];
        $path = '/web/orders';
        if (($payload['paymentMethod'] ?? '') === 'store_credit') {
            $path = '/web/credit-orders';
        } elseif (!empty($payload['codDelivered'])) {
            $path = '/web/delivered-orders';
        } else {
            foreach ($payload['lines'] as $line) {
                if (array_key_exists('discountAmount', $line)) {
                    $path = '/web/discounted-orders';
                    break;
                }
            }
        }
        $phases['آماده‌سازی سفارش'] = (hrtime(true) - $prepare) / 1e6;
        $res = LMC_Client::post($path, $payload, $deadline, $timings);

        if (is_wp_error($res)) {
            self::fail($order, $res, LMC_Client::is_retryable($res), $timings[0]['http'] ?? null);
            return;
        }

        // HTTP 2xx alone does not prove the invoice was recorded. Reuse the frozen
        // externalId on retry so an unknown outcome cannot create a second sale.
        if (!is_array($res) || !is_string($res['invoiceId'] ?? null) || trim($res['invoiceId']) === '') {
            self::fail($order, new WP_Error('lmc_order_bad_response', 'پاسخ سامانه شناسه فاکتور معتبر ندارد؛ نتیجه ثبت هنوز مشخص نیست.'), true);
            return;
        }

        $ack_ms = (int) round(microtime(true) * 1000);
        $order->update_meta_data(self::META_INVOICE, $res['invoiceId']);
        // ACK کسر محلی: پاسخ فاکتور واترمارک هر تنوع پس از Commit را دارد.
        LMC_Stock_Ledger::ack_order($order, $res['stock'] ?? null, (string) ($payload['warehouseId'] ?? ''),
            LMC_Stock_Ledger::sent_from($payload, $order->get_meta(self::META_LINES)), $epoch);
        $order->update_meta_data(self::META_NUMBER, (string) ($res['number'] ?? ''));
        $order->delete_meta_data(self::META_ERROR);
        $order->delete_meta_data(self::META_ERROR_CODE);
        $note = sprintf(
            /* translators: %s: شماره فاکتور در سامانه لیبل مد */
            __('در لیبل مد ثبت شد — فاکتور %s', 'labelmod-connector'),
            (string) ($res['number'] ?? '—')
        );
        $started_ms = (int) $order->get_meta(self::META_PAID_AT_MS);
        if ($started_ms > 0 && $ack_ms >= $started_ms) {
            $note .= sprintf('؛ از تأیید پرداخت تا پاسخ حسابداری: %d میلی‌ثانیه', $ack_ms - $started_ms);
        }
        if ($timings) {
            $http_ms = (int) round(array_sum(array_column($timings, 'http')));
            $note .= sprintf('؛ رفت‌وبرگشت HTTP در تلاش موفق: %d میلی‌ثانیه', $http_ms);
            if ($deadline !== null && $started_ms > 0 && isset(self::$payment_started[$order_id])
                && self::$payment_started[$order_id] === $started_ms && $ack_ms >= $started_ms + $http_ms) {
                $note .= sprintf('؛ پردازش وردپرس بیرون از HTTP: %d میلی‌ثانیه', $ack_ms - $started_ms - $http_ms);
            }
            if (count(array_column($timings, 'core')) === count($timings)) {
                $core_ms = (int) round(array_sum(array_column($timings, 'core')));
                if ($core_ms <= $http_ms) {
                    $note .= sprintf('؛ داخل API حسابداری: %d؛ انتقال و سربار HTTP: %d میلی‌ثانیه', $core_ms, $http_ms - $core_ms);
                }
            }
        }
        $labels = ['access' => 'دسترسی', 'inbox' => 'کنترل تکرار', 'stocklock' => 'قفل موجودی',
            'draft' => 'ساخت فاکتور', 'lines' => 'اقلام', 'settle' => 'تسویه', 'finalize' => 'نهایی‌سازی',
            'commit' => 'ثبت تراکنش', 'replay' => 'بازیابی ثبت قبلی', 'ack' => 'خواندن نتیجه'];
        foreach ($timings as $sample) {
            foreach ($sample['stages'] ?? [] as $key => $duration) {
                $phases[$labels[$key]] = $duration;
            }
        }
        $details = [];
        foreach ($phases as $label => $duration) {
            $details[] = $label . ' ' . round($duration, 1);
        }
        $note .= '؛ جزئیات تلاش موفق (میلی‌ثانیه) ' . implode('، ', $details);
        $order->add_order_note($note);

        // ⚠️ مقایسه مبلغ، و چرا نه یک بررسی ساکت.
        //
        // مبلغ فاکتور از **جمع سطرها در دیتابیس** می‌آید، نه از عددی
        // که ما فرستادیم. اگر با جمع ووکامرس یکی نباشد، یعنی جایی
        // گرد کردن یا تبدیل واحد فرق کرده — و آن اختلاف تا وقتی روی
        // سفارش نوشته نشود، ماه‌ها بعد در مغایرت‌گیری پیدا می‌شود.
        $sent     = (int) ($payload['paidAmount'] ?? self::to_rial($order->get_total()));
        $recorded = isset($res['payableAmount']) ? (string) $res['payableAmount'] : '';
        if ($recorded !== '' && $recorded !== (string) $sent) {
            $order->add_order_note(sprintf(
                /* translators: 1: مبلغ ووکامرس 2: مبلغ لیبل مد — هر دو ریال */
                __('⚠️ اختلاف مبلغ: ووکامرس %1$s ریال، لیبل مد %2$s ریال. بررسی شود.', 'labelmod-connector'),
                number_format_i18n((float) $sent),
                number_format_i18n((float) $recorded)
            ));
        }

        $order->save();
        if ($order->get_payment_method() === 'lmc_credit' && $order->has_status('on-hold')) {
            $order->payment_complete();
        }
        lmc_log(sprintf('سفارش %d ثبت شد → %s', $order_id, (string) ($res['number'] ?? '')));
    }

    /** Freeze the exact order and item identities before the first HTTP attempt. */
    public static function snapshot(WC_Order $order)
    {
        $saved = $order->get_meta(self::META_PAYLOAD);
        if (is_array($saved) && is_array($order->get_meta(self::META_LINES))) {
            // Older connectors froze Shopino as a bank gateway. Only repair a
            // definitively rejected request; leave unknown outcomes replayable.
            if ($order->get_meta(self::META_INVOICE) === ''
                && ($saved['paymentMethod'] ?? null) === 'gateway'
                && empty($saved['paymentRef'])
                && $order->get_meta(self::META_PAID) === 'yes'
                && ($order->get_meta(self::META_ERROR_CODE) === 'lmc_ref_required'
                    || ($order->get_meta(self::META_ERROR_CODE) === ''
                        && $order->get_meta(self::META_ERROR) === 'روش پرداخت «gateway» شماره پیگیری لازم دارد'))
                && $order->get_payment_method() === 'shopino'
                && ($saved['externalId'] ?? null) === (string) $order->get_id()) {
                $saved['paymentMethod'] = 'shopino';
                $order->update_meta_data(self::META_PAYLOAD, $saved);
                $order->save();
            }
            // فقط مرجع جاافتاده تکمیل می‌شود؛ مبلغ، اقلام و هویت snapshot ثابت‌اند.
            // paymentRef عضو اثرانگشت runOnce در /web/orders نیست؛ پاسخ نامعلوم
            // همچنان با همان externalId بازپخش می‌شود، نه با فاکتور تازه.
            if (!array_key_exists('paymentRef', $saved) && $order->get_meta(self::META_INVOICE) === '') {
                $ref = self::audited_payment_reference($order);
                if (is_wp_error($ref)) { return $ref; }
                if ($ref !== '') {
                    $saved['paymentRef'] = $ref;
                    $order->update_meta_data(self::META_PAYLOAD, $saved);
                    $order->save();
                }
            }
            return $saved;
        }
        if ($order->get_meta(self::META_INVOICE) !== '') {
            return new WP_Error('lmc_legacy_line_map', 'نگاشت اقلام فاکتور قدیمی موجود نیست؛ تطبیق دستی لازم است.');
        }
        $payload = self::build_payload($order);
        if (is_wp_error($payload)) { return $payload; }
        $map = [];
        $n = 0;
        foreach ($order->get_items() as $id => $item) {
            if ($item instanceof WC_Order_Item_Product && (int) $item->get_quantity() > 0) {
                $map[(int) $id] = ++$n;
            }
        }
        $order->update_meta_data(self::META_PAYLOAD, $payload);
        $order->update_meta_data(self::META_LINES, $map);
        $order->save();
        return $payload;
    }

    /**
     * شرط ارسال در لحظه اجرای هر کار و Retry دوباره بررسی می‌شود.
     * به این ترتیب سفارش لغوشده پس از صف‌شدن نیز ارسال نمی‌شود.
     */
    private static function is_eligible(WC_Order $order): bool
    {
        if ($order->get_payment_method() === 'lmc_credit') {
            return $order->has_status('on-hold') && $order->get_meta('_lmc_credit_requested') === 'yes';
        }
        return $order->get_meta(self::META_PAID) === 'yes'
            && $order->has_status(['processing', 'completed', 'refunded'])
            && (($order->get_payment_method() !== 'cod' && !is_array($order->get_meta('_lmc_reservation_payload')))
                || $order->has_status('completed')
                || ($order->has_status('refunded') && $order->get_meta(self::META_DELIVERED) === 'yes'));
    }

    /**
     * بدنه درخواست.
     *
     * @return array|WP_Error
     */
    public static function build_payload(WC_Order $order)
    {
        $branch    = (string) lmc_setting('branch_id');
        $warehouse = (string) lmc_setting('warehouse_id');
        $reservation = $order->get_meta('_lmc_reservation_payload');
        if (is_array($reservation)) {
            $branch = (string) ($reservation['branchId'] ?? '');
            $warehouse = (string) ($reservation['warehouseId'] ?? '');
        }
        if ($branch === '' || $warehouse === '') {
            return new WP_Error(
                'lmc_not_configured',
                __('شعبه و انبار در تنظیمات افزونه انتخاب نشده‌اند.', 'labelmod-connector'),
                ['kind' => LMC_Client::PERMANENT]
            );
        }

        $lines = [];
        $guides = [];
        foreach ($order->get_items() as $item) {
            if (!$item instanceof WC_Order_Item_Product) {
                continue;
            }
            $product = $item->get_product();
            $sku     = $product ? (string) $product->get_sku() : '';
            if ($sku === '') {
                return new WP_Error(
                    'lmc_missing_sku',
                    sprintf(
                        /* translators: %s: نام کالا در ووکامرس */
                        __('کالای «%s» در ووکامرس SKU ندارد. بدون SKU، سامانه نمی‌داند کدام کالا فروخته شده.', 'labelmod-connector'),
                        $item->get_name()
                    ),
                    ['kind' => LMC_Client::PERMANENT]
                );
            }

            $qty = (int) $item->get_quantity();
            if ($qty <= 0) {
                continue;
            }

            self::append_guide($guides, $item, $sku);

            // ⚠️ قیمت واحد از **مبلغ پرداختی سطر** حساب می‌شود، نه از
            //    قیمت محصول: کوپن تخفیف و قیمت حراج همه در
            //    `get_total()` نشسته‌اند. مشتری همان را پرداخت کرده و
            //    دفتر باید همان را ثبت کند.
            //
            //    مالیات عمداً کنار گذاشته می‌شود: نرخ مالیات در آن
            //    سامانه یک تنظیم است و اگر روزی روشن شود، همان یک
            //    تعریف باید همه‌جا حاکم باشد — نه عددی که ووکامرس
            //    حساب کرده.
            $raw_total = trim((string) $item->get_total());
            $line_total = self::to_rial($raw_total);
            $unit       = (int) round($line_total / $qty);
            $discount = null;
            // هر تخفیف کوپن مثبت (کامل، جزئی، تقسیم‌پذیر یا نه) صریح می‌رود: قیمت اصلی واقعی
            // = get_subtotal()/qty (قیمت پیش از کوپن؛ حراجِ بی کوپن همان خالص است و تخفیفی
            // نمی‌سازد) و تخفیف = اصلی − خالص. پیش‌تر کوپنِ تقسیم‌پذیر به‌شکل «قیمت کمتر بی
            // تخفیف» ثبت می‌شد (F-1405-000007). فقط پس از تأیید پرداخت؛ مبلغ اصلی بدشکل،
            // منفی یا کمتر از خالص تخفیفی نمی‌سازد.
            $subtotal = trim((string) $item->get_subtotal());
            if (self::is_eligible($order) && preg_match('/^\d+(?:\.\d+)?$/D', $raw_total)
                && preg_match('/^\d+(?:\.\d+)?$/D', $subtotal) && self::to_rial($subtotal) > $line_total) {
                $gross = self::exact_rial($subtotal);
                $net = self::exact_rial($raw_total);
                if ($gross === null || $net === null || $gross % $qty !== 0) {
                    // تخفیف واقعی هست ولی دقیق نمایش‌پذیر نیست: بسته، نه ارسالِ بی تخفیف.
                    if ($line_total === 0) { $unit = 0; }
                    else { return new WP_Error('lmc_line_rounding', 'مبلغ سطر با قیمت واحد صحیح برابر نیست؛ قیمت اصلی و تخفیف را بررسی کنید. اختلاف مبلغ ارسال نشد.', ['kind' => LMC_Client::PERMANENT]); }
                } else {
                    $unit = intdiv($gross, $qty);
                    $discount = $gross - $net;
                }
            }
            if ($unit <= 0) {
                return new WP_Error(
                    'lmc_zero_price',
                    sprintf(
                        /* translators: %s: نام کالا */
                        __('قیمت پرداختی کالای «%s» صفر است و ثبت نمی‌شود.', 'labelmod-connector'),
                        $item->get_name()
                    ),
                    ['kind' => LMC_Client::PERMANENT]
                );
            }

            // بی تخفیف، خالص باید دقیقاً بر تعداد تقسیم شود؛ اختلاف گردکردن بدهی نمی‌سازد.
            if ($discount === null && $unit * $qty !== $line_total) {
                return new WP_Error('lmc_line_rounding', 'مبلغ سطر با قیمت واحد صحیح برابر نیست؛ قیمت اصلی و تخفیف را بررسی کنید. اختلاف مبلغ ارسال نشد.', ['kind' => LMC_Client::PERMANENT]);
            }

            $lines[] = [
                'sku'       => $sku,
                'qty'       => (string) $qty,
                'unitPrice' => (string) $unit,
            ];
            if ($discount !== null) { $lines[count($lines) - 1]['discountAmount'] = (string) $discount; }
        }

        if (!$lines) {
            return new WP_Error(
                'lmc_empty_order',
                __('این سفارش هیچ قلم قابل ارسالی ندارد.', 'labelmod-connector'),
                ['kind' => LMC_Client::PERMANENT]
            );
        }

        $checkout = $order->get_meta('_lmc_checkout_hold');
        $applied = 0;
        foreach ($order->get_items('fee') as $fee) {
            if (is_array($checkout) && $fee->get_meta('_lmc_credit_hold') === $checkout['hold'] && !$applied
                && self::to_rial($fee->get_total()) === -$checkout['amount'] && self::to_rial($fee->get_total_tax()) === 0) {
                $applied = $checkout['amount'];
                continue;
            }
            if (self::to_rial($fee->get_total()) !== 0 || self::to_rial($fee->get_total_tax()) !== 0) {
                return new WP_Error('lmc_fee_review', 'این سفارش کارمزد یا تخفیف مستقل دارد. برای تعیین حساب آن به بررسی مالی نیاز است.', ['kind' => LMC_Client::PERMANENT]);
            }
        }
        $shipping = self::to_rial($order->get_shipping_total());
        $paid     = self::to_rial($order->get_total()) + $applied;
        if (is_array($checkout) && ($checkout['total'] !== $paid
            || $checkout['branchId'] !== $branch || $checkout['externalId'] !== (string) $order->get_id()
            || LMC_Instore::normalize_mobile((string) $order->get_billing_phone()) !== $checkout['mobile']
            || $order->get_payment_method() !== ($checkout['bank'] ?: 'lmc_credit')
            || ($checkout['bank'] && (!$applied || !trim((string) $order->get_transaction_id()) || $order->get_meta(self::META_PAID) !== 'yes')))) {
            return new WP_Error('lmc_credit_mismatch', 'مبلغ، صاحب سفارش یا تأیید پرداخت با اعتبار مطابقت ندارد.');
        }

        $payload = [
            'branchId'       => $branch,
            'warehouseId'    => $warehouse,
            // هویت این عملیات. شماره سفارش ووکامرس، نه چیزی که ما
            // می‌سازیم — تا ارسال دوباره همان سفارش شناخته شود.
            'externalId'     => (string) $order->get_id(),
            'lines'          => $lines,
            'shippingAmount' => (string) $shipping,
            'paymentMethod'  => self::map_payment_method($order),
            'paidAmount'     => (string) $paid,
            'siteTotals'     => ['tax' => (string) self::to_rial($order->get_total_tax()), 'total' => (string) $paid],
            'note'           => self::note($order),
        ];

        if (is_array($checkout)) {
            $payload['paymentMethod'] = 'store_credit';
            $payload['checkoutHold'] = $checkout['hold'];
        }
        $mobile = self::mobile($order);
        if ($mobile !== '') {
            $payload['customerMobile'] = $mobile;
            $profile = self::customer_profile($order, $guides);
            if ($profile) {
                $payload['customerProfile'] = $profile;
            }
            $name = trim($order->get_billing_first_name() . ' ' . $order->get_billing_last_name());
            if ($name !== '') {
                $payload['customerName'] = $name;
            }
        }

        $ref = (string) $order->get_transaction_id();
        if ($ref === '') {
            $ref = self::audited_payment_reference($order);
            if (is_wp_error($ref)) { return $ref; }
        }
        if ($ref !== '') {
            $payload['paymentRef'] = $ref;
        }

        return $payload;
    }



    /** تنها مدرک مسیر تأیید دستیِ مجاز؛ وضعیت سفارش جای نشان پرداخت را نمی‌گیرد. */
    private static function audited_payment_reference(WC_Order $order)
    {
        if ($order->get_meta(self::META_PAID) !== 'yes') { return ''; }
        $evidence = $order->get_meta('_lmc_payment_evidence');
        if (!is_array($evidence) || !is_string($evidence['reference'] ?? null)
            || (int) ($evidence['actor'] ?? 0) <= 0 || empty($evidence['at'])) { return ''; }
        $ref = trim($evidence['reference']);
        if (mb_strlen($ref, 'UTF-8') > 120) {
            return new WP_Error('lmc_payment_reference_invalid', 'شماره سند دریافت وجه باید حداکثر ۱۲۰ نویسه باشد؛ سند تأیید دستی را بررسی کنید.', ['kind' => LMC_Client::PERMANENT]);
        }
        return $ref;
    }

    /** مبلغ ووکامرس به ریالِ دقیق، یا null اگر منفی، بدشکل یا کسری از ریال باشد (بی float). */
    public static function exact_rial(string $amount): ?int
    {
        if (!preg_match('/^(\d+)(?:\.(\d+))?$/D', $amount, $m)) { return null; }
        $shift = lmc_setting('currency_unit') === 'toman' ? 1 : 0;
        $fraction = rtrim($m[2] ?? '', '0');
        if (strlen($fraction) > $shift) { return null; }
        $digits = ltrim($m[1] . str_pad($fraction, $shift, '0'), '0');
        if (strlen($digits) > 18) { return null; }
        return $digits === '' ? 0 : (int) $digits;
    }

    /**
     * تبدیل مبلغ ووکامرس به **ریال صحیح**.
     *
     * ⚠️ این تابع جایی است که یک اشتباه، همه اعداد را یک صفر جابه‌جا
     *    می‌کند. سامانه لیبل مد ریال نگه می‌دارد؛ بیشتر سایت‌های
     *    ایرانی تومان. تنظیم `currency_unit` صریح پرسیده می‌شود چون
     *    حدس‌زدنش از کد ارز ووکامرس قابل اعتماد نیست — «IRT»، «تومان»
     *    و افزونه‌های محلی هرکدام چیزی می‌نویسند.
     *
     *    خروجی همیشه **عدد صحیح** است: پول در آن سامانه اعشار ندارد.
     */
    public static function to_rial($amount): int
    {
        $value = (float) $amount;
        if (lmc_setting('currency_unit') === 'toman') {
            $value *= 10;
        }
        return (int) round($value);
    }

    /**
     * درگاه ووکامرس → کد روش پرداخت لیبل مد.
     *
     * نگاشت یک تنظیم است، نه یک `switch` در کد: هر سایت درگاه خودش را
     * دارد (زرین‌پال، آیدی‌پی، ملت…) و افزودن یکی تازه نباید یک
     * ویرایش فایل باشد.
     *
     * پیش‌فرض `gateway` است چون سفارش سایت پرداخت‌شده معمولاً از درگاه
     * می‌آید؛ اگر نگاشتی نباشد، سفارش رد نمی‌شود.
     */
    public static function map_payment_method(WC_Order $order): string
    {
        $id  = (string) $order->get_payment_method();
        if ($id === 'lmc_credit') { return 'store_credit'; }
        if ($id === 'shopino') {
            return 'shopino';
        }
        $map = self::parse_map((string) lmc_setting('payment_map'));
        return $map[$id] ?? 'gateway';
    }

    /** «zarinpal=gateway» در هر خط. */
    public static function parse_map(string $raw): array
    {
        $out = [];
        foreach (preg_split('/\r\n|\r|\n/', $raw) as $line) {
            $line = trim($line);
            if ($line === '' || strpos($line, '=') === false) {
                continue;
            }
            [$from, $to] = array_map('trim', explode('=', $line, 2));
            if ($from !== '' && $to !== '') {
                $out[$from] = $to;
            }
        }
        return $out;
    }

    /**
     * موبایل مشتری.
     *
     * نرمال‌سازی اینجا انجام **نمی‌شود**: آن سامانه خودش
     * `sales.normalize_mobile()` دارد و «۰۹۱۲…» و «+98912…» را یکی
     * می‌کند. یک نسخه دوم اینجا یعنی دو تعریف از یک قاعده.
     */
    private static function mobile(WC_Order $order): string
    {
        $phone = self::digits(trim((string) $order->get_billing_phone()));
        return $phone;
    }

    private static function digits(string $text): string
    {
        return strtr($text, array_combine(preg_split('//u', '۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩', -1, PREG_SPLIT_NO_EMPTY), str_split('01234567890123456789')));
    }

    private static function append_guide(array &$guides, WC_Order_Item_Product $item, string $sku): void
    {
        $guide = is_callable([$item, 'get_meta']) ? $item->get_meta('_labelmod_size_guide', true) : null;
        if (is_array($guide) && is_numeric($guide['height'] ?? null) && is_numeric($guide['weight'] ?? null)
            && is_scalar($guide['size'] ?? null)) {
            $guides[] = ['sku' => $sku, 'height' => (float) $guide['height'], 'weight' => (float) $guide['weight'],
                'size' => trim(strip_tags((string) $guide['size']))];
        }
    }

    public static function refresh_profile(WC_Order $order): void
    {
        if (!current_user_can('manage_woocommerce') || !current_user_can('edit_shop_order', $order->get_id())
            || !$order->get_meta(self::META_INVOICE)) {
            return;
        }
        $guides = [];
        foreach ($order->get_items() as $item) {
            if (!$item instanceof WC_Order_Item_Product || !$item->get_product()) { continue; }
            self::append_guide($guides, $item, (string) $item->get_product()->get_sku());
        }
        $result = LMC_Client::post('/web/customer-profile', [
            'externalId' => (string) $order->get_id(), 'customerMobile' => self::mobile($order),
            'customerName' => trim($order->get_billing_first_name() . ' ' . $order->get_billing_last_name()),
            'customerProfile' => self::customer_profile($order, $guides),
        ]);
        $order->add_order_note(!is_wp_error($result) && !empty($result['accepted'])
            ? 'تکمیل فیلدهای خالی مشتری در حسابداری بررسی شد. اطلاعات ثبت‌شده حفظ شد.'
            : 'تکمیل اطلاعات مشتری تأیید نشد. تطبیق فاکتور، موبایل و اتصال حسابداری را بررسی کنید.');
    }

    private static function customer_profile(WC_Order $order, array $guides): array
    {
        $read = static function ($method) use ($order) {
            return is_callable([$order, $method]) ? trim(strip_tags((string) $order->$method())) : '';
        };
        $province = $read('get_billing_state');
        if ($province !== '' && function_exists('WC') && isset(WC()->countries)) {
            $states = WC()->countries->get_states($read('get_billing_country') ?: 'IR');
            $province = $states[$province] ?? $province;
        }
        // Do not attribute a gift recipient's measurements to the buyer.
        $shipping = self::digits($read('get_shipping_phone'));
        $buyer = self::mobile($order);
        if ($shipping !== '' && substr(preg_replace('/\D/', '', $shipping), -10) !== substr(preg_replace('/\D/', '', $buyer), -10)) {
            $guides = [];
        }
        return array_filter([
            'province' => $province, 'city' => $read('get_billing_city'),
            'address' => trim($read('get_billing_address_1') . ' ' . $read('get_billing_address_2')),
            'postalCode' => preg_replace('/[ -]/', '', self::digits($read('get_billing_postcode'))),
            'guides' => $guides,
        ]);
    }

    private static function note(WC_Order $order): string
    {
        $note = trim((string) $order->get_customer_note());
        $head = sprintf(
            /* translators: %s: شماره سفارش ووکامرس */
            __('سفارش سایت #%s', 'labelmod-connector'),
            $order->get_order_number()
        );
        $full = $note === '' ? $head : $head . ' — ' . $note;
        // ستون یادداشت ۵۰۰ کاراکتر می‌گیرد؛ بلندتر ۴۰۰ می‌گرفت.
        return mb_substr($full, 0, 500);
    }

    /**
     * شکست — با Backoff نمایی، یا توقف.
     *
     * توقف روی خطای دائمی عمدی است: SKU نداشتن یا شعبه نامعتبر با
     * تلاش دوباره درست نمی‌شود و صفی که تا ابد یک سفارش غلط را
     * می‌فرستد، فقط لاگ را پر می‌کند و مشکل واقعی را پنهان.
     */
    private static function fail(WC_Order $order, WP_Error $err, bool $retryable, ?float $http_ms = null): void
    {
        $attempts = (int) $order->get_meta(self::META_ATTEMPTS) + 1;
        $order->update_meta_data(self::META_ATTEMPTS, $attempts);
        $order->update_meta_data(self::META_ERROR, $err->get_error_message());
        $order->update_meta_data(self::META_ERROR_CODE, $err->get_error_code());

        $message = $err->get_error_message();
        if ($http_ms !== null) {
            $message .= sprintf(' (HTTP %d میلی‌ثانیه)', round($http_ms));
        }
        $retry = $retryable && $attempts < self::MAX_ATTEMPTS;
        if ($retry) {
            // ۱، ۲، ۴، ۸، ۱۶ دقیقه — هر کدام با jitter بین نیمه و کامل، و Retry-After ۴۲۹ به‌عنوان کف.
            $delay = LMC_Queue::retry_delay($attempts, $err);
            $order->add_order_note(sprintf(
                /* translators: 1: پیام خطا 2: شماره تلاش 3: سقف تلاش */
                __('ارسال به لیبل مد ناموفق بود (%1$s). تلاش %2$d از %3$d — دوباره تلاش می‌شود.', 'labelmod-connector'),
                $message,
                $attempts,
                self::MAX_ATTEMPTS
            ));
        } else {
            $order->update_meta_data(self::META_STOPPED, 'yes');
            $order->add_order_note(sprintf(
                /* translators: %s: پیام خطا */
                __('⛔ ارسال به لیبل مد متوقف شد: %s — این سفارش باید دستی بررسی شود.', 'labelmod-connector'),
                $message
            ));
        }

        $order->save();
        // Publish the outcome before replacing any event queued during HTTP.
        // A transient failure retains its full backoff; a terminal one leaves
        // no queued work. send() also protects already-dispatched workers.
        if ($retry) {
            LMC_Queue::reschedule(LMC_ORDER_EVENT, [$order->get_id()], $delay);
        } else {
            LMC_Queue::stop(LMC_ORDER_EVENT, [$order->get_id()]);
        }
        lmc_log(sprintf('سفارش %d ناموفق: %s', $order->get_id(), $err->get_error_message()));
    }

    // ── جعبه کنار سفارش ─────────────────────────────────────────────

    public static function meta_box(): void
    {
        $screens = ['shop_order', 'woocommerce_page_wc-orders'];
        foreach ($screens as $screen) {
            add_meta_box(
                'lmc_status',
                __('لیبل مد', 'labelmod-connector'),
                [__CLASS__, 'render_meta_box'],
                $screen,
                'side'
            );
        }
    }

    public static function render_meta_box($post): void
    {
        $order = $post instanceof WC_Order ? $post : wc_get_order($post->ID ?? 0);
        if (!$order) {
            return;
        }

        $invoice = (string) $order->get_meta(self::META_NUMBER);
        $error   = (string) $order->get_meta(self::META_ERROR);

        if ($invoice !== '') {
            printf(
                '<p>✅ %s <strong>%s</strong></p>',
                esc_html__('ثبت شد — فاکتور', 'labelmod-connector'),
                esc_html($invoice)
            );
            return;
        }

        if (class_exists('LMC_Order_Reservation') && ($order->get_payment_method() === 'cod' || is_array($order->get_meta(LMC_Order_Reservation::PAYLOAD)))) {
                $state = $order->get_meta(LMC_Order_Reservation::STATE);
                $labels = ['reserved' => 'موجودی قابل فروش رزرو شده است.', 'released' => 'رزرو آزاد شده است.', 'consumed' => 'رزرو مصرف شده است.'];
                echo '<p>' . esc_html($labels[$state] ?? 'رزرو هنوز تأیید نشده است؛ صف و خطای رزرو را بررسی کنید.') . '</p>';
                echo '<p>' . esc_html__('خروج کالا و ثبت وجه فقط پس از تحویل (تکمیل‌شده) و تأیید واقعی دریافت وجه انجام می‌شود.', 'labelmod-connector') . '</p>';
                $reservation_error = (string) $order->get_meta(LMC_Order_Reservation::ERROR);
                if ($reservation_error !== '') { echo '<p role="alert">' . esc_html($reservation_error) . '</p>'; }
                $retry_url = wp_nonce_url(admin_url('admin-post.php?action=lmc_resend&order=' . $order->get_id()), 'lmc_resend_' . $order->get_id());
                printf('<p><a class="button" href="%s">%s</a></p>', esc_url($retry_url), esc_html__('ارسال دوباره رزرو', 'labelmod-connector'));
        }
        if ($order->get_meta(self::META_PAID) !== 'yes') {
            $confirm_url = wp_nonce_url(
                admin_url('admin-post.php?action=lmc_confirm_payment&order=' . $order->get_id()),
                'lmc_confirm_payment_' . $order->get_id()
            );
            printf('<p>%s</p><p><a class="button" href="%s">%s</a></p>',
                esc_html__('تأیید دریافت وجه موجود نیست. برای سفارش قدیمی، ابتدا سند دریافت وجه را بررسی کنید.', 'labelmod-connector'),
                esc_url($confirm_url), esc_html__('بررسی و تأیید دریافت وجه', 'labelmod-connector'));
            return;
        }

        if ($error !== '') {
            printf('<p style="color:#b32d2e">⛔ %s</p>', esc_html($error));
        } else {
            printf('<p>%s</p>', esc_html__('هنوز به لیبل مد فرستاده نشده.', 'labelmod-connector'));
        }

        $url = wp_nonce_url(
            admin_url('admin-post.php?action=lmc_resend&order=' . $order->get_id()),
            'lmc_resend_' . $order->get_id()
        );
        printf(
            '<p><a class="button" href="%s">%s</a></p>',
            esc_url($url),
            esc_html__('ارسال دوباره', 'labelmod-connector')
        );
    }

    /**
     * ارسال دستی.
     *
     * بی‌خطر است حتی اگر سفارش قبلاً رفته باشد: سرور `externalId` را
     * می‌شناسد و همان فاکتور را برمی‌گرداند، نه یکی تازه.
     */
    public static function handle_resend(): void
    {
        $order_id = isset($_GET['order']) ? (int) $_GET['order'] : 0;
        if (!current_user_can('edit_shop_orders') || $order_id <= 0) {
            wp_die(esc_html__('دسترسی ندارید.', 'labelmod-connector'));
        }
        check_admin_referer('lmc_resend_' . $order_id);

        $order = wc_get_order($order_id);
        if ($order) {
            if (class_exists('LMC_Order_Reservation')) {
                LMC_Order_Reservation::retry($order);
            }
            self::retry($order);
        }

        wp_safe_redirect(wp_get_referer() ?: admin_url('admin.php?page=wc-orders'));
        exit;
    }

    /** Explicit manual retry; the admin handler checks capability and nonce. */
    public static function retry(WC_Order $order): void
    {
        if ($order->get_meta(self::META_INVOICE) !== '') {
            return;
        }
        // The human decision reopens delivery, keeping the frozen payload and
        // diagnostic error until a definitive response confirms the invoice.
        $order->update_meta_data(self::META_ATTEMPTS, 0);
        $order->delete_meta_data(self::META_STOPPED);
        $order->save();
        if (!LMC_Queue::forget(LMC_ORDER_EVENT, [$order->get_id()])) {
            $order->add_order_note('لیبل مد: پاک‌کردن ثبت شکست صف ناموفق بود؛ اگر ارسال دوباره متوقف شد، «ارسال دوباره» را تکرار کنید.');
            $order->save();
        }
        self::send($order->get_id());
    }

    /** مسیر صریح بازیابی سفارش قدیمی؛ وضعیت سفارش هرگز مدرک دریافت پول نیست. */
    public static function confirm_legacy_payment(WC_Order $order, string $reference)
    {
        if (!current_user_can('manage_woocommerce') || !current_user_can('edit_shop_order', $order->get_id())) {
            return new WP_Error('payment_confirmation_forbidden', 'اجازه تأیید دریافت وجه ندارید.');
        }
        $reference = trim($reference);
        if ($reference === '' || strlen($reference) > 500 || !$order->has_status(['processing', 'completed'])) {
            return new WP_Error('payment_confirmation_invalid', 'سفارش و شماره سند دریافت وجه را بررسی کنید.');
        }
        if ($order->get_meta(self::META_PAID) === 'yes') {
            return true;
        }
        $order->add_order_note(sprintf('لیبل مد: دریافت وجه با بررسی دستی تأیید شد. کاربر %d؛ سند: %s', get_current_user_id(), $reference));
        $order->update_meta_data('_lmc_payment_evidence', [
            'reference' => $reference, 'actor' => get_current_user_id(), 'at' => gmdate('c'),
        ]);
        $order->update_meta_data(self::META_PAID, 'yes');
        $order->save();
        LMC_Queue::enqueue(LMC_ORDER_EVENT, [$order->get_id()]);
        return true;
    }

    public static function handle_confirm_payment(): void
    {
        $order_id = absint($_GET['order'] ?? $_POST['order'] ?? 0);
        if ($order_id <= 0 || !current_user_can('manage_woocommerce') || !current_user_can('edit_shop_order', $order_id)) {
            wp_die(esc_html__('دسترسی ندارید.', 'labelmod-connector'));
        }
        check_admin_referer('lmc_confirm_payment_' . $order_id);
        $order = wc_get_order($order_id);
        if (!$order) {
            wp_die(esc_html__('سفارش یافت نشد.', 'labelmod-connector'));
        }
        if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST') {
            $reference = isset($_POST['reference']) && is_string($_POST['reference'])
                ? sanitize_text_field(wp_unslash($_POST['reference'])) : '';
            $result = self::confirm_legacy_payment($order, $reference);
            if (is_wp_error($result)) {
                wp_die(esc_html($result->get_error_message()));
            }
            wp_safe_redirect(admin_url('admin.php?page=wc-orders&action=edit&id=' . $order_id));
            exit;
        }
        header('Content-Type: text/html; charset=UTF-8');
        echo '<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><title>تأیید دریافت وجه</title><body>';
        echo '<h1>تأیید دریافت وجه سفارش ' . esc_html((string) $order_id) . '</h1>';
        echo '<p>فقط پس از تطبیق مبلغ با رسید بانک یا دریافت واقعی وجه، شماره سند را وارد کنید. وضعیت «در حال انجام» به‌تنهایی کافی نیست.</p>';
        echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
        echo '<input type="hidden" name="action" value="lmc_confirm_payment">';
        echo '<input type="hidden" name="order" value="' . esc_attr((string) $order_id) . '">';
        wp_nonce_field('lmc_confirm_payment_' . $order_id);
        echo '<label>شماره سند دریافت وجه <input name="reference" required maxlength="150"></label> ';
        echo '<button type="submit">دریافت وجه را بررسی و تأیید کردم</button></form></body></html>';
        exit;
    }
}
