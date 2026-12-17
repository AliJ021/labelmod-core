<?php
/**
 * تست منطق افزونه ووکامرس — بدون وردپرس، بدون ووکامرس.
 *
 *   php integrations/woocommerce/test/payload-test.php
 *
 * ── چرا این فایل وجود دارد ──────────────────────────────────────────
 *
 * سه چیز در این افزونه هست که اشتباهشان **بی‌صدا** است:
 *
 * ۱. **تبدیل تومان به ریال.** یک ضربدر ۱۰ که جا بیفتد، همه مبالغ یک
 *    صفر کم می‌گیرند و هیچ خطایی هم رخ نمی‌دهد — فقط دفتر یک‌دهم
 *    فروش را نشان می‌دهد.
 *
 * ۲. **قیمت واحد از مبلغ پرداختی سطر.** اگر از قیمت محصول خوانده
 *    شود، کوپن تخفیف ناپدید می‌شود و دفتر درآمدی می‌نویسد که دریافت
 *    نشده.
 *
 * ۳. **نگاشت درگاه.** یک خط بدشکل در تنظیمات نباید کل ارسال را
 *    بشکند.
 *
 * هیچ‌کدام با «افزونه فعال شد و خطا نداد» معلوم نمی‌شوند. برای همین
 * اینجا با Stub سنجیده می‌شوند، نه روی یک وردپرس واقعی.
 */

declare(strict_types=1);

// ── حداقلِ وردپرس/ووکامرس که این کد لمس می‌کند ──────────────────────

define('ABSPATH', __DIR__);
define('LMC_VERSION', 'test');
define('LMC_ORDER_EVENT', 'lmc_send_order');
define('MINUTE_IN_SECONDS', 60);

$GLOBALS['lmc_test_settings'] = [];
$GLOBALS['lmc_test_actions'] = [];
$GLOBALS['lmc_test_orders'] = [];
$GLOBALS['lmc_test_scheduled'] = [];
$GLOBALS['lmc_test_confirm_allowed'] = false;

function current_user_can(string $capability, ...$args): bool
{
    return $GLOBALS['lmc_test_confirm_allowed'];
}

function get_current_user_id(): int { return 42; }

function add_action(string $hook, $callback): void
{
    $GLOBALS['lmc_test_actions'][$hook] = $callback;
}

function wc_get_order(int $order_id)
{
    return $GLOBALS['lmc_test_orders'][$order_id] ?? false;
}

function wp_next_scheduled(string $hook, array $args)
{
    foreach ($GLOBALS['lmc_test_scheduled'] as $event) {
        if ($event['hook'] === $hook && $event['args'] === $args) {
            return $event['timestamp'];
        }
    }
    return false;
}

function wp_schedule_single_event(int $timestamp, string $hook, array $args): void
{
    $GLOBALS['lmc_test_scheduled'][] = compact('timestamp', 'hook', 'args');
}

function wp_clear_scheduled_hook(string $hook, array $args): void
{
    $GLOBALS['lmc_test_scheduled'] = array_values(array_filter(
        $GLOBALS['lmc_test_scheduled'],
        fn($event) => $event['hook'] !== $hook || $event['args'] !== $args
    ));
}

function lmc_setting(string $key, $default = '')
{
    return $GLOBALS['lmc_test_settings'][$key] ?? $default;
}

function lmc_log(string $message): void {}

function __(string $text, string $domain = ''): string
{
    return $text;
}

function mb_substr_polyfill(string $s, int $start, int $len): string
{
    return function_exists('mb_substr') ? mb_substr($s, $start, $len) : substr($s, $start, $len);
}

class WP_Error
{
    private string $code;
    private string $message;
    private $data;

    public function __construct(string $code = '', string $message = '', $data = null)
    {
        $this->code    = $code;
        $this->message = $message;
        $this->data    = $data;
    }

    public function get_error_code(): string
    {
        return $this->code;
    }

    public function get_error_message(): string
    {
        return $this->message;
    }

    public function get_error_data()
    {
        return $this->data;
    }
}

function is_wp_error($thing): bool
{
    return $thing instanceof WP_Error;
}

/** فقط چیزی که `build_payload` صدا می‌زند. */
class WC_Order_Item_Product
{
    public function get_meta($key, $single = true)
    {
        return $key === '_labelmod_size_guide' && $this->product->get_sku() === 'SKU-A'
            ? ['height' => '180', 'weight' => '80', 'size' => 'L', 'other' => 'ignored'] : '';
    }
    public string $name;
    public int $qty;
    public string $total;
    public ?string $subtotal = null;
    private $product;

    public function __construct(string $sku, int $qty, string $total, string $name = 'کالا')
    {
        $this->name    = $name;
        $this->qty     = $qty;
        $this->total   = $total;
        $this->product = $sku === '' ? new LMC_Test_Product('') : new LMC_Test_Product($sku);
    }

    public function get_product()
    {
        return $this->product;
    }

    public function get_quantity(): int
    {
        return $this->qty;
    }

    public function get_total(): string
    {
        return $this->total;
    }

    public function get_subtotal(): string { return $this->subtotal ?? $this->total; }

    public function get_name(): string
    {
        return $this->name;
    }
}

class LMC_Test_Product
{
    private string $sku;

    public function __construct(string $sku)
    {
        $this->sku = $sku;
    }

    public function get_sku(): string
    {
        return $this->sku;
    }
}

class WC_Order
{
    public array $items = [];
    public string $total = '0';
    public string $shipping = '0';
    public string $phone = '';
    public string $first = '';
    public string $last = '';
    public string $method = 'zarinpal';
    public string $txn = '';
    public string $customer_note = '';
    public int $id = 1001;
    public string $status = 'processing';
    private array $meta = [];

    public array $fees = [];
    public function get_total_tax(): string { return "0"; }
    public function get_items($kind = "line_item"): array
    {
        return $kind === "fee" ? $this->fees : $this->items;
    }

    public function get_total(): string
    {
        return $this->total;
    }

    public function get_shipping_total(): string
    {
        return $this->shipping;
    }

    public function get_billing_city(): string { return 'کرمان'; }
    public function get_billing_postcode(): string { return '۷۶۱۲۳-۴۵۶۷۸'; }
    public function get_billing_phone(): string
    {
        return $this->phone;
    }

    public function get_billing_first_name(): string
    {
        return $this->first;
    }

    public function get_billing_last_name(): string
    {
        return $this->last;
    }

    public function get_payment_method(): string
    {
        return $this->method;
    }

    public function get_transaction_id(): string
    {
        return $this->txn;
    }

    public function payment_complete() { $this->status = 'processing'; }
    public function get_date_paid() { return new DateTimeImmutable(); }

    public function get_customer_note(): string
    {
        return $this->customer_note;
    }

    public function get_id(): int
    {
        return $this->id;
    }

    public function get_order_number(): string
    {
        return (string) $this->id;
    }

    public function has_status($status): bool
    {
        return in_array($this->status, (array) $status, true);
    }

    public function get_meta(string $key)
    {
        return $this->meta[$key] ?? '';
    }

    public function update_meta_data(string $key, $value): void
    {
        $this->meta[$key] = $value;
    }

    public function delete_meta_data(string $key): void
    {
        unset($this->meta[$key]);
    }

    public function add_order_note(string $note): void {}

    public function save(): void {}
}

// افزونه بدون این ثابت‌ها بارگذاری نمی‌شود؛ فایل اصلی را نمی‌خوانیم
// چون به وردپرس واقعی نیاز دارد.
define('LMC_STOCK_EVENT', 'lmc_sync_stock');
define('LMC_INSTORE_EVENT', 'lmc_sync_instore');

require_once __DIR__ . '/../labelmod-connector/includes/class-lmc-client.php';
require_once __DIR__ . '/../labelmod-connector/includes/class-lmc-queue.php';
// ارسال سفارش دورهٔ واترمارک را با خود درخواست یخ می‌کند (docs/STOCK-SYNC-PROTOCOL.md).
function get_option($key, $default = false) { return $default; }
function update_option($key, $value, $autoload = null) { return true; }
// دورهٔ واترمارک موجودی از جدول گزینه‌ها با SQL خوانده می‌شود (نه Cache)؛ گزینه نیست = دورهٔ ۱.
$GLOBALS['wpdb'] = new class {
    public string $prefix = 'wp_';
    public string $options = 'wp_options';
    public string $last_error = '';
    public function prepare($q, ...$a) { return $q; }
    // قفل نام‌دار صف بحرانی گرفته می‌شود (رفتار قفل و شکستش در queue-test.php)؛ بقیه «ردیف نیست».
    public function get_var($q) { return str_contains($q, 'GET_LOCK') || str_contains($q, 'RELEASE_LOCK') ? '1' : null; }
    public function query($q) { return 1; }
};
require_once __DIR__ . '/../labelmod-connector/includes/class-lmc-push-guard.php';
require_once __DIR__ . '/../labelmod-connector/includes/class-lmc-stock-ledger.php';
require_once __DIR__ . '/../labelmod-connector/includes/class-lmc-stock-review.php';
require_once __DIR__ . '/../labelmod-connector/includes/class-lmc-order-sync.php';
require_once __DIR__ . '/../labelmod-connector/includes/class-lmc-stock-sync.php';
require_once __DIR__ . '/../labelmod-connector/includes/class-lmc-instore.php';

// ── ابزار ادعا ──────────────────────────────────────────────────────

$failed = 0;
$passed = 0;

function assert_eq(string $label, $actual, $expected): void
{
    global $failed, $passed;
    if ($actual === $expected) {
        $passed++;
        printf("  ✓ %s = %s\n", $label, var_export($actual, true));
        return;
    }
    $failed++;
    printf(
        "  ✗ %s\n      انتظار: %s\n      واقعی : %s\n",
        $label,
        var_export($expected, true),
        var_export($actual, true)
    );
}

function set_settings(array $s): void
{
    $GLOBALS['lmc_test_settings'] = array_merge([
        'branch_id'     => 'b-uuid',
        'warehouse_id'  => 'w-uuid',
        'currency_unit' => 'toman',
        'payment_map'   => '',
    ], $s);
}

// ── احراز پرداخت و بازبینی وضعیت ───────────────────────────────────

echo "── احراز پرداخت سفارش ───────────────────────────────────────\n";

LMC_Order_Sync::init();
assert_eq(
    'فقط رویداد موفق پرداخت سفارش را صف می‌کند',
    isset($GLOBALS['lmc_test_actions']['woocommerce_payment_complete']),
    true
);
$manual = new WC_Order();
$manual->id = 7000;
$manual->txn = 'manual-test';
$GLOBALS['lmc_test_orders'][$manual->id] = $manual;
$early = $GLOBALS['lmc_test_actions']['woocommerce_order_status_processing'];
$early($manual->id, $manual);
assert_eq('تغییر دستی وضعیت پرداخت را تأیید نمی‌کند', $manual->get_meta(LMC_Order_Sync::META_PAID), '');
$GLOBALS['lmc_test_actions']['woocommerce_pre_payment_complete']($manual->id, $manual->txn);
$early($manual->id, $manual);
assert_eq('اعلان پیش از پرداخت به‌تنهایی مجوز ساخت فاکتور نیست', $manual->get_meta(LMC_Order_Sync::META_PAID), '');

$paid_order = new WC_Order();
$GLOBALS['lmc_test_orders'][$paid_order->id] = $paid_order;
LMC_Order_Sync::payment_complete($paid_order->id);
assert_eq('تأیید پرداخت ثبت می‌شود', $paid_order->get_meta(LMC_Order_Sync::META_PAID), 'yes');
assert_eq('پرداخت موفق یک کار می‌سازد', count($GLOBALS['lmc_test_scheduled']), 1);

// کار صف‌شده بعد از لغو باید پیش از ساخت payload و POST متوقف شود.
$paid_order->status = 'cancelled';
LMC_Order_Sync::send($paid_order->id);
assert_eq('سفارش لغوشده ثبت نمی‌شود', $paid_order->get_meta(LMC_Order_Sync::META_INVOICE), '');
assert_eq('سفارش لغوشده حتی به ساخت بدنه نمی‌رسد', $paid_order->get_meta(LMC_Order_Sync::META_ERROR), '');

$cod_order = new WC_Order();
$cod_order->id = 1002;
$cod_order->method = 'cod';
$GLOBALS['lmc_test_orders'][$cod_order->id] = $cod_order;
LMC_Order_Sync::send($cod_order->id);
assert_eq('پرداخت در محل بدون payment_complete ثبت نمی‌شود', $cod_order->get_meta(LMC_Order_Sync::META_INVOICE), '');
assert_eq('پرداخت در محل حتی به ساخت بدنه نمی‌رسد', $cod_order->get_meta(LMC_Order_Sync::META_ERROR), '');

$legacy_order = new WC_Order();
$legacy_order->id = 1003;
$denied = LMC_Order_Sync::confirm_legacy_payment($legacy_order, 'BANK-123');
assert_eq('تأیید دستی بدون دسترسی رد می‌شود', $denied->get_error_code(), 'payment_confirmation_forbidden');
assert_eq('رد مجوز هیچ نشان پرداختی نمی‌سازد', $legacy_order->get_meta(LMC_Order_Sync::META_PAID), '');
$GLOBALS['lmc_test_confirm_allowed'] = true;
$empty = LMC_Order_Sync::confirm_legacy_payment($legacy_order, ' ');
assert_eq('بدون سند دریافت وجه تأیید نمی‌شود', $empty->get_error_code(), 'payment_confirmation_invalid');
$legacy_order->status = 'cancelled';
$cancelled = LMC_Order_Sync::confirm_legacy_payment($legacy_order, 'BANK-123');
assert_eq('سفارش لغوشده دستی هم ثبت نمی‌شود', $cancelled->get_error_code(), 'payment_confirmation_invalid');
$legacy_order->status = 'completed';
assert_eq('سفارش قدیمی با تأیید صریح بازیابی می‌شود', LMC_Order_Sync::confirm_legacy_payment($legacy_order, 'BANK-123'), true);
assert_eq('مدرک دریافت وجه نگهداری می‌شود', $legacy_order->get_meta('_lmc_payment_evidence')['reference'], 'BANK-123');
assert_eq('عامل تأیید دریافت وجه ثبت می‌شود', $legacy_order->get_meta('_lmc_payment_evidence')['actor'], 42);
assert_eq('تأیید دستی نشان پرداخت را می‌سازد', $legacy_order->get_meta(LMC_Order_Sync::META_PAID), 'yes');
$queued = count($GLOBALS['lmc_test_scheduled']);
LMC_Order_Sync::confirm_legacy_payment($legacy_order, 'BANK-123');
assert_eq('تأیید دوباره صف را تکراری نمی‌کند', count($GLOBALS['lmc_test_scheduled']), $queued);
$GLOBALS['lmc_test_confirm_allowed'] = false;

// پرداخت تأیید شده است ولی صف پیش از آزادشدن وضعیت on-hold اجرا می‌شود.
$delayed_order = new WC_Order();
$delayed_order->id = 1004;
$delayed_order->status = 'on-hold';
$GLOBALS['lmc_test_orders'][1004] = $delayed_order;
LMC_Order_Sync::payment_complete(1004);
$GLOBALS['lmc_test_scheduled'] = []; // WP-Cron رویداد تک‌اجرا را پیش از callback حذف می‌کند.
LMC_Order_Sync::send(1004);
assert_eq('پرداخت معلق هنوز ارسال نشده', $delayed_order->get_meta(LMC_Order_Sync::META_INVOICE), '');
$status_hook = $GLOBALS['lmc_test_actions']['woocommerce_order_status_changed'] ?? null;
assert_eq('تغییر وضعیت مسیر بازیابی پرداخت تأییدشده دارد', is_callable($status_hook), true);
if (is_callable($status_hook)) {
    $status_hook(1004);
    assert_eq('وضعیت نامجاز دوباره صف نمی‌سازد', count($GLOBALS['lmc_test_scheduled']), 0);
    $delayed_order->status = 'processing';
    $status_hook(1004);
    assert_eq('پرداخت تأییدشده پس از آزادشدن وضعیت دوباره صف می‌شود', count($GLOBALS['lmc_test_scheduled']), 1);
    $status_hook(1004);
    assert_eq('بازخوانی تغییر وضعیت صف تکراری نمی‌سازد', count($GLOBALS['lmc_test_scheduled']), 1);
    $GLOBALS['lmc_test_scheduled'] = [];
    foreach (['cod', 'bacs'] as $method) {
        $cod_order->method = $method;
        $status_hook($cod_order->id);
        assert_eq('تغییر وضعیت بدون مدرک پرداخت صف نمی‌سازد: ' . $method, count($GLOBALS['lmc_test_scheduled']), 0);
    }
    foreach ([LMC_Order_Sync::META_ERROR => 'خطای دائمی', LMC_Order_Sync::META_ATTEMPTS => 6, LMC_Order_Sync::META_INVOICE => 'ثبت‌شده'] as $key => $value) {
        $delayed_order->update_meta_data($key, $value);
        $status_hook(1004);
        assert_eq('تغییر وضعیت خطا/سقف تلاش/فاکتور قبلی را دور نمی‌زند: ' . $key, count($GLOBALS['lmc_test_scheduled']), 0);
        $delayed_order->delete_meta_data($key);
    }
}

// ── واحد پول ────────────────────────────────────────────────────────

echo "── تبدیل واحد پول ────────────────────────────────────────────\n";

set_settings(['currency_unit' => 'toman']);
assert_eq('تومان → ریال (×۱۰)', LMC_Order_Sync::to_rial('150000'), 1500000);
assert_eq('تومان با اعشار گرد می‌شود', LMC_Order_Sync::to_rial('150000.4'), 1500004);

set_settings(['currency_unit' => 'rial']);
assert_eq('ریال دست‌نخورده می‌ماند', LMC_Order_Sync::to_rial('1500000'), 1500000);

// ⚠️ خروجی همیشه صحیح است: پول در آن سامانه اعشار ندارد و رشته‌ای با
//    نقطه، همان‌جا روی Regex رد می‌شد.
assert_eq('خروجی همیشه int است', is_int(LMC_Order_Sync::to_rial('1.5')), true);

// ── نگاشت درگاه ─────────────────────────────────────────────────────

echo "\n── نگاشت درگاه پرداخت ────────────────────────────────────────\n";

$map = LMC_Order_Sync::parse_map("zarinpal=gateway\n cod = cash \n\nbadline\n=x\ny=");
assert_eq('خط سالم خوانده شد', $map['zarinpal'] ?? null, 'gateway');
assert_eq('فاصله اضافه نادیده گرفته می‌شود', $map['cod'] ?? null, 'cash');
assert_eq('خط بدون = رد می‌شود', isset($map['badline']), false);
assert_eq('کلید خالی رد می‌شود', isset($map['']), false);
assert_eq('مقدار خالی رد می‌شود', isset($map['y']), false);

set_settings(['payment_map' => "zarinpal=gateway\ncod=cash"]);
$o         = new WC_Order();
$o->method = 'cod';
assert_eq('درگاه نگاشت‌شده', LMC_Order_Sync::map_payment_method($o), 'cash');

$o->method = 'unknown-gateway';
// درگاه ناشناخته نباید سفارش را رد کند: «gateway» یک پیش‌فرض معقول
// است و سفارشِ ثبت‌نشده بدتر از روش پرداختِ تقریبی است.
assert_eq('درگاه ناشناخته → پیش‌فرض', LMC_Order_Sync::map_payment_method($o), 'gateway');

// ── ساخت بدنه ───────────────────────────────────────────────────────

echo "\n── بدنه درخواست ──────────────────────────────────────────────\n";

set_settings([]);
$order        = new WC_Order();
$order->items = [
    // ۲ عدد، مجموع ۲۴۰٬۰۰۰ تومان → واحد ۱۲۰٬۰۰۰ تومان = ۱٬۲۰۰٬۰۰۰ ریال
    new WC_Order_Item_Product('SKU-A', 2, '240000'),
    new WC_Order_Item_Product('SKU-B', 1, '90000'),
];
$order->total    = '360000';
$order->shipping = '30000';
$order->phone    = '09123456789';
$order->first    = 'علی';
$order->last     = 'رضایی';
$order->txn      = 'REF-9';

$payload = LMC_Order_Sync::build_payload($order);
assert_eq('بدنه ساخته شد', is_array($payload), true);
assert_eq('شناسه سفارش، هویت عملیات است', $payload['externalId'], '1001');
assert_eq('قیمت واحد از مبلغ پرداختی سطر', $payload['lines'][0]['unitPrice'], '1200000');
assert_eq('تعداد رشته است', $payload['lines'][0]['qty'], '2');
assert_eq('کرایه جدا از اقلام', $payload['shippingAmount'], '300000');
assert_eq('مبلغ پرداختی', $payload['paidAmount'], '3600000');
assert_eq('راهنمای سایز هر قلم و نشانی', $payload['customerProfile'], [
    'city' => 'کرمان', 'postalCode' => '7612345678',
    'guides' => [['sku' => 'SKU-A', 'height' => 180.0, 'weight' => 80.0, 'size' => 'L']],
]);
assert_eq('موبایل بدون نرمال‌سازی محلی', $payload['customerMobile'], '09123456789');
assert_eq('نام مشتری', $payload['customerName'], 'علی رضایی');
assert_eq('شماره پیگیری', $payload['paymentRef'], 'REF-9');

// مرجع تأیید دستی باید همراه همان snapshot ثابت به Core برسد.
$withFee = clone $order;
$withFee->fees = [new class {
    public function get_total(): string { return '2500'; }
    public function get_total_tax(): string { return '0'; }
}];
assert_eq('کارمزد مستقل باید پیش از ارسال بررسی شود', LMC_Order_Sync::build_payload($withFee)->get_error_code(), 'lmc_fee_review');

$manual = clone $order;
$manual->txn = '';
$manual->update_meta_data('_lmc_payment_evidence', ['reference' => 'TEST-BANK-123', 'actor' => 42, 'at' => '2026-10-03T00:00:00Z']);
assert_eq('مدرک بدون نشان پرداخت مرجع نمی‌سازد', isset(LMC_Order_Sync::build_payload($manual)['paymentRef']), false);
$manual->update_meta_data(LMC_Order_Sync::META_PAID, 'yes');
assert_eq('مرجع تأیید دستی وارد بدنه می‌شود', LMC_Order_Sync::build_payload($manual)['paymentRef'], 'TEST-BANK-123');
$manual->txn = 'GATEWAY-123';
assert_eq('مرجع درگاه بر سند دستی مقدم است', LMC_Order_Sync::build_payload($manual)['paymentRef'], 'GATEWAY-123');
$manual->txn = '';
$frozen = $payload;
unset($frozen['paymentRef']);
$line_map = [10 => 1, 20 => 2];
$marketplace = clone $order;
$marketplace->id = 9029;
$marketplace->method = 'shopino';
$marketplace->txn = '';
$marketplace->update_meta_data(LMC_Order_Sync::META_PAID, 'yes');
assert_eq('وصول شاپینو حساب مستقل دارد', LMC_Order_Sync::map_payment_method($marketplace), 'shopino');
$new_marketplace = LMC_Order_Sync::build_payload($marketplace);
assert_eq('شماره سفارش جای پیگیری بانک فرستاده نمی‌شود', isset($new_marketplace['paymentRef']), false);
$legacy = array_merge($new_marketplace, ['paymentMethod' => 'gateway']);
$marketplace->update_meta_data(LMC_Order_Sync::META_PAYLOAD, $legacy);
$marketplace->update_meta_data(LMC_Order_Sync::META_LINES, $line_map);
$marketplace->update_meta_data(LMC_Order_Sync::META_ERROR, 'قطع ارتباط');
assert_eq('نتیجه نامعلوم با همان تصویر قبلی بازپخش می‌شود', LMC_Order_Sync::snapshot($marketplace), $legacy);
$marketplace->update_meta_data(LMC_Order_Sync::META_ERROR, 'روش پرداخت «gateway» شماره پیگیری لازم دارد');
$marketplace->update_meta_data(LMC_Order_Sync::META_INVOICE, 'already-confirmed');
LMC_Order_Sync::retry($marketplace);
assert_eq('ارسال دستی مجدد شناسه فاکتور ثبت‌شده را نگه می‌دارد', $marketplace->get_meta(LMC_Order_Sync::META_INVOICE), 'already-confirmed');
assert_eq('تصویر فاکتور تاییدشده ثابت است', LMC_Order_Sync::snapshot($marketplace), $legacy);
$marketplace->delete_meta_data(LMC_Order_Sync::META_INVOICE);
assert_eq('سفارش متوقف فقط روش وصولش تغییر می‌کند', LMC_Order_Sync::snapshot($marketplace), $new_marketplace);
assert_eq('تکرار تصویر اصلاح‌شده همان تصویر است', LMC_Order_Sync::snapshot($marketplace), $new_marketplace);
assert_eq('شناسه سطرها بعد از اصلاح ثابت است', $marketplace->get_meta(LMC_Order_Sync::META_LINES), $line_map);
$manual->update_meta_data(LMC_Order_Sync::META_PAYLOAD, $frozen);
$manual->update_meta_data(LMC_Order_Sync::META_LINES, $line_map);
$manual->total = '1';
$manual->items = [];
$repaired = LMC_Order_Sync::snapshot($manual);
assert_eq('مرجع جاافتاده snapshot تکمیل می‌شود', $repaired['paymentRef'], 'TEST-BANK-123');
$without_ref = $repaired;
unset($without_ref['paymentRef']);
assert_eq('تمام snapshot مالی و هویت قبلی ثابت می‌ماند', $without_ref, $frozen);
assert_eq('نگاشت اقلام ثابت می‌ماند', $manual->get_meta(LMC_Order_Sync::META_LINES), $line_map);
assert_eq('تلاش تکراری همان payload را می‌دهد', LMC_Order_Sync::snapshot($manual), $repaired);
$manual->update_meta_data('_lmc_payment_evidence', ['reference' => 'CHANGED', 'actor' => 42, 'at' => '2026-10-03T00:00:00Z']);
assert_eq('مرجع موجود snapshot جایگزین نمی‌شود', LMC_Order_Sync::snapshot($manual), $repaired);
$manual->update_meta_data(LMC_Order_Sync::META_PAYLOAD, $frozen);
$manual->update_meta_data(LMC_Order_Sync::META_INVOICE, 'already-recorded');
assert_eq('snapshot فاکتور ثبت‌شده تغییر نمی‌کند', LMC_Order_Sync::snapshot($manual), $frozen);
$manual->delete_meta_data(LMC_Order_Sync::META_INVOICE);
$manual->update_meta_data('_lmc_payment_evidence', ['reference' => str_repeat('ر', 121), 'actor' => 42, 'at' => '2026-10-03T00:00:00Z']);
assert_eq('مرجع بلند بدون قطع متن رد می‌شود', LMC_Order_Sync::snapshot($manual)->get_error_code(), 'lmc_payment_reference_invalid');
assert_eq('مرجع نامعتبر snapshot را تغییر نمی‌دهد', $manual->get_meta(LMC_Order_Sync::META_PAYLOAD), $frozen);

// تخفیف کامل فقط با مبلغ اصلی مثبت و صفر دقیق، بدون تغییر نگهبان پرداخت.
$free = new WC_Order();
$free->total = '0';
$free->shipping = '0';
$free_item = new WC_Order_Item_Product('FREE-SKU', 1, '0');
$free_item->subtotal = '450000';
$free->items = [$free_item];
assert_eq('تخفیف کامل بدون تأیید پرداخت پذیرفته نیست', LMC_Order_Sync::build_payload($free)->get_error_code(), 'lmc_zero_price');
$free->update_meta_data(LMC_Order_Sync::META_PAID, 'yes');
$free_payload = LMC_Order_Sync::build_payload($free);
assert_eq('قیمت اصلی واقعی محفوظ است', $free_payload['lines'][0]['unitPrice'], '4500000');
assert_eq('تخفیف کامل صریح است', $free_payload['lines'][0]['discountAmount'], '4500000');
assert_eq('سفارش رایگان پرداخت ساختگی ندارد', $free_payload['paidAmount'], '0');
assert_eq('snapshot رایگان تکرارپذیر است', LMC_Order_Sync::snapshot($free), LMC_Order_Sync::snapshot($free));
$free->items[] = new WC_Order_Item_Product('NORMAL-SKU', 1, '20000');
$free->total = '20000';
$mixed = LMC_Order_Sync::build_payload($free);
assert_eq('سطر عادی در سفارش مختلط بدون فیلد تازه است', $mixed['lines'][1], ['sku' => 'NORMAL-SKU', 'qty' => '1', 'unitPrice' => '200000']);
assert_eq('پرداخت مختلط فقط مبلغ واقعی است', $mixed['paidAmount'], '200000');
assert_eq('تغییر بعدی سفارش snapshot رایگان را عوض نمی‌کند', LMC_Order_Sync::snapshot($free), $free_payload);
foreach (['', '-0.01', '-1', '0.001', 'not-money'] as $bad_total) {
    $bad_free = clone $free;
    $bad_free->items = [new WC_Order_Item_Product('BAD-SKU', 1, $bad_total)];
    $bad_free->items[0]->subtotal = '450000';
    assert_eq('قیمت ناقص/منفی/گردشده رایگان نیست: ' . $bad_total, LMC_Order_Sync::build_payload($bad_free)->get_error_code(), 'lmc_zero_price');
}
foreach (['0', '', '-1'] as $bad_subtotal) {
    $bad_free->items = [new WC_Order_Item_Product('BAD-SKU', 1, '0')];
    $bad_free->items[0]->subtotal = $bad_subtotal;
    assert_eq('مبلغ اصلی نامعتبر پذیرفته نیست: ' . $bad_subtotal, LMC_Order_Sync::build_payload($bad_free)->get_error_code(), 'lmc_zero_price');
}
$bad_free->items = [new WC_Order_Item_Product('BAD-SKU', 3, '0')];
$bad_free->items[0]->subtotal = '1';
assert_eq('تقسیم نادقیق مبلغ اصلی مجاز نیست', LMC_Order_Sync::build_payload($bad_free)->get_error_code(), 'lmc_zero_price');
foreach (['rial' => ['10', '12'], 'toman' => ['1', '1.2']] as $currency => [$net, $original]) {
    set_settings(['currency_unit' => $currency]);
    $coupon = new WC_Order();
    $coupon->update_meta_data(LMC_Order_Sync::META_PAID, 'yes');
    $coupon->total = $net; $coupon->shipping = '0';
    $coupon->items = [new WC_Order_Item_Product('COUPON-SKU', 3, $net)];
    $coupon->items[0]->subtotal = $original;
    $discounted = LMC_Order_Sync::build_payload($coupon);
    assert_eq('کوپن چندعددی پیش از ارسال ثابت می‌شود: ' . $currency, LMC_Order_Sync::snapshot($coupon), $discounted);
    assert_eq('تکرار کوپن چندعددی همان بدنه را دارد: ' . $currency, LMC_Order_Sync::snapshot($coupon), $discounted);
    assert_eq('کوپن چندعددی قیمت اصلی واقعی را نگه می‌دارد: ' . $currency, $discounted['lines'][0]['unitPrice'], '4');
    assert_eq('کوپن چندعددی تخفیف دقیق دارد: ' . $currency, $discounted['lines'][0]['discountAmount'], '2');
    assert_eq('کوپن چندعددی با پول دریافت‌شده دقیقاً برابر است: ' . $currency,
        (string) ((int) $discounted['lines'][0]['unitPrice'] * 3 - (int) $discounted['lines'][0]['discountAmount']), $discounted['paidAmount']);
    $coupon->total = $currency === 'rial' ? '11' : '1.1';
    $coupon->items[0]->total = $coupon->total;
    $rounded_up = LMC_Order_Sync::build_payload($coupon);
    assert_eq('گردکردن رو به بالا بدهی ساختگی نمی‌سازد: ' . $currency, $rounded_up['lines'][0]['discountAmount'], '1');
    assert_eq('خالص کوپن رو به بالا دقیق است: ' . $currency,
        (string) ((int) $rounded_up['lines'][0]['unitPrice'] * 3 - (int) $rounded_up['lines'][0]['discountAmount']), $rounded_up['paidAmount']);
    assert_eq('تغییر بعدی کوپن تلاش قبلی را عوض نمی‌کند: ' . $currency, LMC_Order_Sync::snapshot($coupon), $discounted);
    $coupon->items[0]->total = $net;
    $coupon->items[0]->subtotal = $net;
    assert_eq('بدون مبلغ اصلی معتبر اختلاف گردکردن رد می‌شود: ' . $currency,
        LMC_Order_Sync::build_payload($coupon)->get_error_code(), 'lmc_line_rounding');
}
// ── هر تخفیف کوپن مثبت، حتی تقسیم‌پذیر و تک‌عددی، صریح می‌رود (پذیرش زنده F-1405-000007) ──
// پیش‌تر فقط خالص صفر یا تقسیم‌ناپذیر قیمت اصلی + تخفیف می‌فرستاد؛ کوپن ۱۰٪ روی یک عدد
// ۴۵۰٬۰۰۰ تومانی به‌شکل «قیمت ۴۰۵٬۰۰۰ بی تخفیف» ثبت می‌شد و تخفیف از دفتر گم بود.
function coupon_order(array $items, string $total, string $method = 'bacs'): WC_Order
{
    $o = new WC_Order();
    $o->update_meta_data(LMC_Order_Sync::META_PAID, 'yes');
    $o->items = $items; $o->total = $total; $o->shipping = '0'; $o->method = $method;
    return $o;
}
function item(string $sku, int $qty, string $total, ?string $subtotal = null): WC_Order_Item_Product
{
    $i = new WC_Order_Item_Product($sku, $qty, $total); $i->subtotal = $subtotal; return $i;
}
function line_net(array $line): int { return (int) $line['unitPrice'] * (int) $line['qty'] - (int) ($line['discountAmount'] ?? 0); }

foreach (['toman' => 1, 'rial' => 10] as $currency => $f) {
    set_settings(['currency_unit' => $currency]);
    // همان سفارش زنده: ۱ عدد، ۴۵۰٬۰۰۰ تومان، کوپن ۱۰٪.
    $p = LMC_Order_Sync::build_payload(coupon_order([item('ONE', 1, (string) (405000 * $f), (string) (450000 * $f))], (string) (405000 * $f)));
    assert_eq("تک‌عددی با کوپن: قیمت اصلی ($currency)", $p['lines'][0]['unitPrice'], '4500000');
    assert_eq("تک‌عددی با کوپن: تخفیف صریح ($currency)", $p['lines'][0]['discountAmount'] ?? null, '450000');
    assert_eq("تک‌عددی با کوپن: خالص = پرداخت ($currency)", (string) line_net($p['lines'][0]), $p['paidAmount']);
    // چندعددیِ تقسیم‌پذیر.
    $p = LMC_Order_Sync::build_payload(coupon_order([item('MULTI', 2, (string) (810000 * $f), (string) (900000 * $f))], (string) (810000 * $f)));
    assert_eq("چندعددی تقسیم‌پذیر: قیمت اصلی ($currency)", $p['lines'][0]['unitPrice'], '4500000');
    assert_eq("چندعددی تقسیم‌پذیر: تخفیف ($currency)", $p['lines'][0]['discountAmount'] ?? null, '900000');
}
set_settings(['currency_unit' => 'toman']);
// جزئی + کامل + عادی (و قیمت حراج بی کوپن) در یک سفارش.
$p = LMC_Order_Sync::build_payload(coupon_order([
    item('PART', 1, '405000', '450000'),
    item('FULL', 1, '0', '300000'),
    item('PLAIN', 2, '200000'),
    item('SALE', 1, '80000', '80000'),
], '685000'));
assert_eq('مختلط: جزئی صریح', [$p['lines'][0]['unitPrice'], $p['lines'][0]['discountAmount'] ?? null], ['4500000', '450000']);
assert_eq('مختلط: کامل صریح', [$p['lines'][1]['unitPrice'], $p['lines'][1]['discountAmount'] ?? null], ['3000000', '3000000']);
assert_eq('مختلط: سطر عادی بی فیلد تازه', $p['lines'][2], ['sku' => 'PLAIN', 'qty' => '2', 'unitPrice' => '1000000']);
assert_eq('قیمت حراج بی کوپن قیمت اصلی ساختگی نمی‌گیرد', $p['lines'][3], ['sku' => 'SALE', 'qty' => '1', 'unitPrice' => '800000']);
$sum = 0; foreach ($p['lines'] as $l) { $sum += line_net($l); }
assert_eq('مختلط: جمع خالص سطرها = پرداخت', (string) $sum, $p['paidAmount']);
// پرداخت در محلِ تحویل‌شده همان قاعده را دارد.
$cod = coupon_order([item('COD', 1, '405000', '450000')], '405000', 'cod');
$cod->status = 'completed';
$p = LMC_Order_Sync::build_payload($cod);
assert_eq('COD تحویل‌شده: تخفیف صریح', [$p['lines'][0]['unitPrice'], $p['lines'][0]['discountAmount'] ?? null], ['4500000', '450000']);
// بدون تأیید پرداخت، تخفیف ساخته نمی‌شود (همان نگهبان قبلی).
$unpaid = coupon_order([item('UNPAID', 1, '405000', '450000')], '405000');
$unpaid->delete_meta_data(LMC_Order_Sync::META_PAID);
assert_eq('بی تأیید پرداخت فیلد تخفیف نمی‌آید', array_key_exists('discountAmount', LMC_Order_Sync::build_payload($unpaid)['lines'][0]), false);
// مبلغ اصلی بدشکل/منفی/کمتر از خالص تخفیف نمی‌سازد؛ تخفیفِ نمایش‌ناپذیر بسته می‌ماند.
foreach (['abc', '-450000', '400000', ''] as $bad) {
    $p = LMC_Order_Sync::build_payload(coupon_order([item('BAD', 1, '405000', $bad)], '405000'));
    assert_eq('مبلغ اصلی نامعتبر تخفیف ساختگی نمی‌سازد: ' . $bad, [$p['lines'][0]['unitPrice'], array_key_exists('discountAmount', $p['lines'][0])], ['4050000', false]);
}
assert_eq('قیمت اصلی تقسیم‌ناپذیر با تخفیف واقعی بسته است',
    LMC_Order_Sync::build_payload(coupon_order([item('ODD', 3, '270000', '300000.1')], '270000'))->get_error_code(), 'lmc_line_rounding');
set_settings(['currency_unit' => 'rial']);
assert_eq('کسر ریال در قیمت اصلی با تخفیف واقعی بسته است',
    LMC_Order_Sync::build_payload(coupon_order([item('FRAC', 1, '4050000', '4500000.5')], '4050000'))->get_error_code(), 'lmc_line_rounding');
set_settings(['currency_unit' => 'toman']);
assert_eq('خالص کسری از ریال با تخفیف واقعی بسته است',
    LMC_Order_Sync::build_payload(coupon_order([item('NETFRAC', 1, '405000.25', '450000')], '405000.25'))->get_error_code(), 'lmc_line_rounding');
assert_eq('خالص صفر با قیمت اصلی نادقیق رایگان ثبت نمی‌شود',
    LMC_Order_Sync::build_payload(coupon_order([item('ZEROFRAC', 1, '0', '450000.25')], '0'))->get_error_code(), 'lmc_zero_price');
assert_eq('بیش از ۱۸ رقم ریال دقیق نیست', LMC_Order_Sync::exact_rial(str_repeat('9', 18)), null);
assert_eq('۱۷ رقم تومان = ۱۸ رقم ریال دقیق است', LMC_Order_Sync::exact_rial(str_repeat('9', 17)), (int) (str_repeat('9', 17) . '0'));
set_settings([]);

// ⚠️ هسته این فایل: جمع سطرها به‌علاوه کرایه باید دقیقاً همان مبلغی
//    باشد که از مشتری گرفته‌ایم. اگر نه، دفتر و درگاه دو عدد متفاوت
//    می‌گویند و کسی نمی‌داند کدام درست است.
$sum = 0;
foreach ($payload['lines'] as $line) {
    $sum += ((int) $line['unitPrice']) * ((int) $line['qty']);
}
$sum += (int) $payload['shippingAmount'];
assert_eq('جمع سطرها + کرایه = مبلغ پرداختی', (string) $sum, $payload['paidAmount']);

// ── خطاهای دائمی ────────────────────────────────────────────────────

echo "\n── آنچه باید رد شود ──────────────────────────────────────────\n";

$noSku        = new WC_Order();
$noSku->items = [new WC_Order_Item_Product('', 1, '100000', 'شلوار بی‌کد')];
$err          = LMC_Order_Sync::build_payload($noSku);
assert_eq('کالای بدون SKU رد می‌شود', is_wp_error($err), true);
assert_eq('و دائمی است، نه قابل تلاش دوباره', $err->get_error_data()['kind'], LMC_Client::PERMANENT);

$freebie        = new WC_Order();
$freebie->items = [new WC_Order_Item_Product('SKU-C', 1, '0', 'هدیه')];
$err            = LMC_Order_Sync::build_payload($freebie);
assert_eq('قلم با قیمت صفر رد می‌شود', is_wp_error($err), true);

$empty        = new WC_Order();
$empty->items = [];
$err          = LMC_Order_Sync::build_payload($empty);
assert_eq('سفارش بی‌قلم رد می‌شود', is_wp_error($err), true);

set_settings(['branch_id' => '', 'warehouse_id' => '']);
$err = LMC_Order_Sync::build_payload($order);
assert_eq('بدون شعبه و انبار، اصلاً فرستاده نمی‌شود', is_wp_error($err), true);


// ═══════════════════════════════════════════════════════════════════
echo "\n── قیمتی که به ویترین می‌رود ────────────────────────────────\n";
// ═══════════════════════════════════════════════════════════════════
// عکسِ `to_rial()` و دقیقاً به همان اندازه حساس: غلط بودنش یعنی همه
// قیمت‌های سایت یک صفر کم یا زیاد داشته باشند.

set_settings(['currency_unit' => 'toman']);
assert_eq('ریال به تومان، تقسیم صحیح',
    LMC_Stock_Sync::price_for_site(['price' => '2000000']), '200000');

set_settings(['currency_unit' => 'rial']);
assert_eq('سایت ریالی، همان عدد',
    LMC_Stock_Sync::price_for_site(['price' => '2000000']), '2000000');

set_settings(['currency_unit' => 'toman']);
// **مهم‌ترین ادعای این بخش.** `null` یعنی «قیمت ندارد»، نه «مجانی».
// نوشتن صفر یعنی ویترین کالا را رایگان بفروشد.
assert_eq('قیمت null دست نمی‌خورد',
    LMC_Stock_Sync::price_for_site(['price' => null]), null);
assert_eq('قیمت غایب دست نمی‌خورد',
    LMC_Stock_Sync::price_for_site([]), null);
assert_eq('قیمت خالی دست نمی‌خورد',
    LMC_Stock_Sync::price_for_site(['price' => '']), null);
// خوراک باید رقم صحیح بدهد. هر چیز دیگری یعنی چیزی عوض شده و حدس‌زدن
// بدتر از ننوشتن است.
assert_eq('قیمت اعشاری رد می‌شود',
    LMC_Stock_Sync::price_for_site(['price' => '2000000.5']), null);
assert_eq('قیمت غیرعددی رد می‌شود',
    LMC_Stock_Sync::price_for_site(['price' => 'رایگان']), null);
assert_eq('قیمت منفی رد می‌شود',
    LMC_Stock_Sync::price_for_site(['price' => '-100']), null);
// صفرِ **واقعی** یعنی قیمت صفر ثبت شده — آن با «قیمت ندارد» یکی نیست.
assert_eq('صفر واقعی همان صفر است',
    LMC_Stock_Sync::price_for_site(['price' => '0']), '0');
assert_eq('قیمت مثبت زیر یک تومان، قیمت قبلی را حفظ می‌کند',
    LMC_Stock_Sync::price_for_site(['price' => '9']), null);
assert_eq('اولین تومان مثبت از بین نمی‌رود',
    LMC_Stock_Sync::price_for_site(['price' => '10']), '1');
assert_eq('تقسیم پول بزرگ از محدوده عدد صحیح PHP عبور نمی‌کند',
    LMC_Stock_Sync::price_for_site(['price' => '99999999999999999999']), '9999999999999999999');

// ═══════════════════════════════════════════════════════════════════
echo "\n── خرید حضوری: نگهبان حلقه ─────────────────────────────────\n";
// ═══════════════════════════════════════════════════════════════════
// ⚠️ **ادعای مرکزی این افزونه.** سفارشی که از سایت آمده اگر به سایت
//    برگردد، رکورد تازه می‌سازد و چرخه بسته می‌شود. سرور هم ردش
//    می‌کند؛ این نگهبان دوم است چون یکی‌شان روزی برداشته می‌شود.

set_settings(['sync_instore' => 'yes']);
assert_eq('سفارش کانال web وارد نمی‌شود',
    LMC_Instore::import_one([
        'invoiceId' => 'x', 'channel' => 'web',
        'customer'  => ['mobile' => '09121110000'],
    ]), 'skipped');

assert_eq('بدون شماره موبایل وارد نمی‌شود',
    LMC_Instore::import_one([
        'invoiceId' => 'x', 'channel' => 'pos', 'customer' => ['mobile' => ''],
    ]), 'skipped');

assert_eq('بدون شناسه فاکتور وارد نمی‌شود',
    LMC_Instore::import_one([
        'invoiceId' => '', 'channel' => 'pos',
        'customer'  => ['mobile' => '09121110000'],
    ]), 'skipped');

assert_eq('ورودی بی‌شکل وارد نمی‌شود', LMC_Instore::import_one('نه یک آرایه'), 'skipped');

// ═══════════════════════════════════════════════════════════════════
echo "\n── نرمال‌سازی شماره موبایل ─────────────────────────────────\n";
// ═══════════════════════════════════════════════════════════════════
// اگر این با `sales.normalize_mobile` یکی نباشد، مشتری‌ای که یک بار
// آنلاین و یک بار حضوری خرید کند **دو حساب** پیدا می‌کند و سابقه‌اش
// بینشان گم می‌شود.

foreach ([
    '09121110000'    => '09121110000',
    '9121110000'     => '09121110000',
    '989121110000'   => '09121110000',
    '00989121110000' => '09121110000',
    '0912 111 0000'  => '09121110000',
    '0912-111-0000'  => '09121110000',
    '۰۹۱۲۱۱۱۰۰۰۰'    => '09121110000',
    '٠٩١٢١١١٠٠٠٠'    => '09121110000',
] as $raw => $want) {
    assert_eq("شماره «{$raw}»", LMC_Instore::normalize_mobile((string) $raw), $want);
}

// چیزی که موبایل ایرانی نیست، حساب نمی‌سازد.
//
// ⚠️ این عمداً با `sales.normalize_mobile` فرق دارد: آنجا شماره
//    نامعتبر دست‌نخورده برمی‌گردد (فقط یکتایی مشتری مهم است)، اینجا رد
//    می‌شود. حساب کاربری با تلفن ثابت نه ورود دارد و نه بازیابی رمز.
//    آن خرید وارد نمی‌شود و لاگ می‌شود — نه اینکه بی‌صدا گم شود.
foreach (['', '021884', '0912111000', '091211100001', 'سلام'] as $bad) {
    assert_eq("«{$bad}» موبایل نیست", LMC_Instore::normalize_mobile($bad), '');
}

// ═══════════════════════════════════════════════════════════════════
echo "\n── اقلامی که روی صفحه می‌روند ──────────────────────────────\n";
// ═══════════════════════════════════════════════════════════════════
// هرچه از سرور بیاید در متا می‌نشیند و بعد روی صفحه می‌رود، پس به
// شکل مورد انتظار محدود می‌شود — نه اینکه ساختار دلخواه ذخیره شود.

$clean = LMC_Instore::clean_lines([
    ['name' => 'شومیز', 'qty' => '2', 'unitPrice' => '2000000', 'extra' => 'نباید بماند'],
    'نه یک آرایه',
]);
assert_eq('سطر بی‌شکل حذف می‌شود', count($clean), 1);
assert_eq('کلید ناشناخته نگه داشته نمی‌شود', isset($clean[0]['extra']), false);
assert_eq('کلید غایب رشته خالی می‌شود', $clean[0]['sku'], '');
assert_eq('نام می‌ماند', $clean[0]['name'], 'شومیز');
assert_eq('ورودی بی‌شکل، آرایه خالی', LMC_Instore::clean_lines('نه'), []);

// ═══════════════════════════════════════════════════════════════════
echo "\n── مبلغ نمایشی خرید حضوری ──────────────────────────────────\n";
// ═══════════════════════════════════════════════════════════════════

set_settings(['currency_unit' => 'toman']);
assert_eq('ریال ذخیره‌شده، تومان نمایش', LMC_Instore::to_site_amount('2000000'), 200000.0);
set_settings(['currency_unit' => 'rial']);
assert_eq('سایت ریالی، همان عدد', LMC_Instore::to_site_amount('2000000'), 2000000.0);
assert_eq('مبلغ بی‌شکل صفر می‌شود', LMC_Instore::to_site_amount('نه عدد'), 0.0);

// ── خلاصه ───────────────────────────────────────────────────────────

echo "\n";
require __DIR__ . '/helpers/stock-run-case.php';
require __DIR__ . '/helpers/checkout-case.php';

if ($failed > 0) {
    printf("✗ %d ادعا شکست خورد (%d پاس)\n", $failed, $passed);
    exit(1);
}
printf("✓ همه %d ادعای افزونه ووکامرس پاس شدند\n", $passed);
