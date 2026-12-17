<?php
defined('ABSPATH') || exit;

/** The authenticated mobile comes from SMS verification, never from a checkout field. */
final class LMC_Credit extends WC_Payment_Gateway
{
    private $balances = [];

    public function __construct()
    {
        $this->id = 'lmc_credit';
        $this->title = $this->method_title = 'اعتبار فروشگاه';
        $this->method_description = 'پرداخت مشتری با اعتبار شمارهٔ تأییدشدهٔ حساب کاربری';
        $this->form_fields = [
            'enabled'=>['type'=>'checkbox','title'=>'فعال کردن اعتبار فروشگاه','default'=>'no'],
            'remainder'=>['type'=>'text','title'=>'شناسهٔ درگاه آنلاین برای باقیمانده',
                'description'=>'درگاه انتقال مستقیم به بانک با شناسه تراکنش. در صورت خالی بودن فقط تسویه کامل با اعتبار فعال است.'],
        ];
        $this->init_settings();
        $this->enabled = $this->get_option('enabled', 'no');
        add_action('woocommerce_update_options_payment_gateways_' . $this->id, [$this, 'process_admin_options']);
    }

    /** Request-scoped lookup, no balance in public options or transients. */
    private function available(string $mobile): int
    {
        if (!isset($this->balances[$mobile])) {
            $result = LMC_Client::post('/web/store-credit', [
                'action'=>'balance','branchId'=>lmc_setting('branch_id'),'mobile'=>$mobile,
            ]);
            $this->balances[$mobile] = is_array($result) ? max(0, (int) ($result['available'] ?? 0)) : 0;
        }
        return $this->balances[$mobile];
    }

    private function bank()
    {
        $code = trim((string) $this->get_option('remainder', ''));
        if (!$code || in_array($code, ['lmc_credit','cod','bacs','cheque','snappay','digipay','shopino'], true)) { return null; }
        $map = LMC_Order_Sync::parse_map((string) lmc_setting('payment_map'));
        if (($map[$code] ?? 'gateway') !== 'gateway') { return null; }
        $bank = WC()->payment_gateways()->payment_gateways()[$code] ?? null;
        return $bank && !$bank->has_fields && $bank->is_available() ? $bank : null;
    }

    public function is_available()
    {
        if (!parent::is_available() || !lmc_setting('api_key') || !lmc_setting('branch_id') || !lmc_setting('warehouse_id')) {
            return false;
        }
        $mobile = LMC_Instore::verified_mobile();
        if (!$mobile || !($credit = $this->available($mobile))) { return false; }
        $total = WC()->cart ? LMC_Order_Sync::to_rial(WC()->cart->get_total('edit')) : 0;
        $amount = min($credit, $total);
        if (lmc_setting('currency_unit') === 'toman') { $amount -= $amount % 10; }
        if (!$amount || ($amount < $total && !$this->bank())) { return false; }
        $this->description = 'اعتبار قابل استفاده ' . number_format(intdiv($amount, 10)) . ' تومان'
            . ($total > $amount ? ' · پرداخت آنلاین باقی‌مانده ' . number_format(intdiv($total - $amount, 10)) . ' تومان' : ' · تسویه کامل');
        return true;
    }

    public function block_data(): array
    {
        if (!is_checkout() || $this->enabled !== 'yes' || !($mobile = LMC_Instore::verified_mobile())) { return []; }
        $amount = $this->available($mobile);
        $unit = lmc_setting('currency_unit') === 'toman' ? 10 : 1;
        $amount -= $amount % $unit;
        if (!$amount) { return []; }
        return ['title'=>$this->title, 'balance'=>(string) $amount, 'unit'=>$unit, 'partial'=>(bool) $this->bank()];
    }

    private function reject(string $message): array
    {
        wc_add_notice($message, 'error');
        return ['result'=>'failure'];
    }

    public function process_payment($order_id)
    {
        $lock = LMC_Queue::try_exclusive('lmc_checkout_credit', [(int) $order_id]);
        if ($lock === null) { return $this->reject('این سفارش در حال پردازش است.'); }
        try {
            return $this->checkout(wc_get_order($order_id));
        } finally {
            LMC_Queue::release($lock);
        }
    }

    private function checkout($order): array
    {
        $mobile = LMC_Instore::verified_mobile();
        if ($this->enabled !== 'yes' || !$mobile || !$order || !$order->needs_payment()
            || (int) $order->get_customer_id() !== get_current_user_id() || $order->get_payment_method() !== $this->id
            || LMC_Instore::normalize_mobile((string) $order->get_billing_phone()) !== $mobile) {
            return $this->reject('موبایل صورتحساب باید با شمارهٔ تأییدشدهٔ حساب یکی باشد.');
        }
        if ($order->get_meta('_lmc_checkout_hold') || $order->get_meta(LMC_Order_Sync::META_INVOICE)
            || $order->get_meta(LMC_Order_Sync::META_PAYLOAD) || $order->get_meta('_lmc_reservation_payload')) {
            return $this->reject('وضعیت پرداخت همین سفارش را در حساب کاربری بررسی کنید.');
        }
        $id = $order->get_id();
        $total = LMC_Order_Sync::exact_rial((string) $order->get_total());
        $amount = min($this->available($mobile), (int) $total);
        $unit = lmc_setting('currency_unit') === 'toman' ? 10 : 1;
        $amount -= $amount % $unit;
        $bank = $amount < $total ? $this->bank() : null;
        if (!$amount || ($amount < $total && !$bank) || $total % $unit || is_wp_error(LMC_Order_Sync::build_payload($order))) {
            return $this->reject('تسویه با اعتبار در دسترس نیست. روش دیگری انتخاب کنید.');
        }
        $claim = ['mobile'=>$mobile,'branchId'=>lmc_setting('branch_id'),'externalId'=>(string) $id];
        $reservation = $claim + [
            'action'=>'reserve','amount'=>(string) $amount,'total'=>(string) $total,
        ];
        $reserved = LMC_Client::post('/web/store-credit', $reservation);
        if (is_wp_error($reserved) && LMC_Client::is_retryable($reserved)) {
            // A lost response can mean a successful hold. Replay only this exact reservation.
            $reserved = LMC_Client::post('/web/store-credit', $reservation);
        }
        if (!is_array($reserved) || empty($reserved['hold']) || ($reserved['amount'] ?? '') !== (string) $amount) {
            return $this->reject('موجودی اعتبار تأیید نشد. صفحه را تازه کنید.');
        }
        $order->update_meta_data('_lmc_checkout_hold', $claim + [
            'hold'=>$reserved['hold'],'amount'=>$amount,'total'=>$total,'bank'=>$bank ? $bank->id : '',
        ]);
        if ($bank) {
            // Keep the original line totals. Only the residual goes to the bank.
            $fee = new WC_Order_Item_Fee();
            $fee->set_name('پرداخت با اعتبار فروشگاه');
            $fee->set_tax_status('none');
            $fee->set_amount(-intdiv($amount, $unit));
            $fee->set_total(-intdiv($amount, $unit));
            $fee->add_meta_data('_lmc_credit_hold', $reserved['hold'], true);
            $order->add_item($fee);
            $order->set_total(intdiv($total - $amount, $unit));
            $order->set_payment_method($bank);
            $order->save();
            $result = $bank->process_payment($id);
            if (($result['result'] ?? '') !== 'success') {
                self::release($id);
                return $this->reject('انتقال به درگاه انجام نشد. وضعیت سفارش را بررسی کنید.');
            }
            return $result;
        }
        $order->update_meta_data('_lmc_credit_requested', 'yes');
        $order->update_status('on-hold', 'در حال ثبت پرداخت با اعتبار فروشگاه');
        LMC_Order_Sync::send($id);
        $fresh = wc_get_order($id);
        if (!$fresh || !$fresh->get_meta(LMC_Order_Sync::META_INVOICE)) {
            if ($fresh && $fresh->get_meta(LMC_Order_Sync::META_STOPPED) === 'yes') {
                return $this->reject('ثبت سفارش تأیید نشد. وضعیت سفارش را در حساب کاربری بررسی کنید.');
            }
            wc_add_notice('در حال بررسی پرداخت هستیم. سفارش تکراری ثبت نکنید.', 'notice');
        }
        WC()->cart->empty_cart();
        return ['result'=>'success','redirect'=>$this->get_return_url($fresh ?: $order)];
    }

    /** Never release credit already used or attached to a captured bank payment. */
    public static function release($id): void
    {
        $order = wc_get_order($id);
        if (!$order || $order->get_meta(LMC_Order_Sync::META_INVOICE) || $order->get_meta(LMC_Order_Sync::META_PAID) === 'yes'
            || $order->get_date_paid() || $order->get_transaction_id() || $order->is_paid()) { return; }
        $hold = $order->get_meta('_lmc_checkout_hold');
        if (!is_array($hold)) { return; }
        $result = LMC_Client::post('/web/store-credit', ['action'=>'cancel','mobile'=>$hold['mobile'],'branchId'=>$hold['branchId'],
            'externalId'=>$hold['externalId'],'hold'=>$hold['hold']]);
        if (!is_array($result) || empty($result['released'])) {
            $order->add_order_note('آزادسازی اعتبار تأیید نشد. پیش از تلاش مجدد، وضعیت حسابداری را بررسی کنید.');
            return;
        }
        foreach ($order->get_items('fee') as $key=>$fee) {
            if ($fee->get_meta('_lmc_credit_hold') === $hold['hold']) { $order->remove_item($key); }
        }
        $order->set_total(intdiv($hold['total'], lmc_setting('currency_unit') === 'toman' ? 10 : 1));
        $order->delete_meta_data('_lmc_checkout_hold');
        $order->delete_meta_data('_lmc_credit_requested');
        $order->save();
    }
}

add_action('woocommerce_order_status_cancelled', [LMC_Credit::class, 'release']);
add_action('woocommerce_order_status_failed', [LMC_Credit::class, 'release']);

add_filter('woocommerce_payment_gateways', static function ($gateways) {
    $gateways[] = LMC_Credit::class;
    return $gateways;
});

add_filter('woocommerce_order_actions', static function ($actions, $order = null) {
    if ($order instanceof WC_Order && !$order->get_meta('_lmc_checkout_hold') && $order->get_payment_method() === 'lmc_credit' && $order->has_status('on-hold')
        && current_user_can('manage_woocommerce')) {
        $actions['lmc_credit'] = 'تسویه با اعتبار لیبل مد';
    }
    if ($order instanceof WC_Order && $order->get_meta(LMC_Order_Sync::META_INVOICE) && current_user_can('manage_woocommerce')) {
        $actions['lmc_profile'] = 'تکمیل اطلاعات مشتری در لیبل مد';
    }
    return $actions;
}, 10, 2);

add_action('woocommerce_order_action_lmc_profile', [LMC_Order_Sync::class, 'refresh_profile']);

// WooCommerce validates the order-edit nonce before dispatching this action.
add_action('woocommerce_order_action_lmc_credit', static function ($order) {
    if (!$order instanceof WC_Order || $order->get_payment_method() !== 'lmc_credit' || !$order->has_status('on-hold')
        || !current_user_can('manage_woocommerce') || !current_user_can('edit_shop_order', $order->get_id())) {
        return;
    }
    if ($order->get_meta(LMC_Order_Sync::META_INVOICE) !== '') {
        $order->payment_complete();
        return;
    }
    $saved = $order->get_meta(LMC_Order_Sync::META_PAYLOAD);
    if (is_array($saved) && LMC_Order_Sync::build_payload($order) !== $saved) {
        $order->add_order_note('سفارش بعد از درخواست اعتبار تغییر کرده است. پیش از هر اقدامی وضعیت فاکتور حسابداری را بررسی کنید.');
        return;
    }
    $order->update_meta_data('_lmc_credit_requested', 'yes');
    $order->delete_meta_data(LMC_Order_Sync::META_STOPPED);
    $order->delete_meta_data(LMC_Order_Sync::META_ATTEMPTS);
    $order->save();
    LMC_Order_Sync::send($order->get_id());
});

add_action('woocommerce_blocks_payment_method_type_registration', static function ($registry) {
    $registry->register(new class extends \Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType {
        protected $name = 'lmc_credit';

        public function initialize()
        {
            $this->settings = get_option('woocommerce_lmc_credit_settings', []);
        }

        public function is_active()
        {
            return $this->get_setting('enabled', 'no') === 'yes' && lmc_setting('api_key')
                && lmc_setting('branch_id') && lmc_setting('warehouse_id');
        }

        public function get_payment_method_script_handles()
        {
            wp_register_script('lmc-credit', plugins_url('credit.js', __FILE__),
                ['wc-blocks-registry', 'wc-settings', 'wp-element'], LMC_VERSION, true);
            return ['lmc-credit'];
        }

        public function get_payment_method_data()
        {
            $gateway = WC()->payment_gateways()->payment_gateways()['lmc_credit'] ?? null;
            return $gateway instanceof LMC_Credit ? $gateway->block_data() : [];
        }
    });
});
