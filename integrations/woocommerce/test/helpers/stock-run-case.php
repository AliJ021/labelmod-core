<?php
/**
 * دابل‌های ذخیره‌سازی و HTTP — **یک پروندهٔ کمکی است، نه یک تست.**
 *
 * `payload-test.php` آن را `require` می‌کند و توابع مشترک (`set_settings`
 * و بقیه) را همان‌جا تعریف کرده. اجرای مستقیم این پرونده یعنی
 * `Call to undefined function set_settings()` و کد خروج ۲۵۵.
 *
 * ⚠️ به همین دلیل از `test/` به `test/helpers/` منتقل شد و نامش دیگر
 *    «test» ندارد: هر کسی که `for f in test/*.php` بزند، دیگر با یک
 *    Fatal روبه‌رو نمی‌شود و گمان نمی‌کند چیزی شکسته است.
 *    `apps/api/test/source-hygiene.test.ts` این را قفل کرده.
 *
 * ⚠️ و نگهبان پایین لازم است چون انتقال به‌تنهایی کافی نیست — کسی
 *    می‌تواند مستقیم همین مسیر را هم اجرا کند.
 */

if (!function_exists('set_settings')) {
    fwrite(STDERR,
        "این پرونده یک کمکی است، نه یک تست — مستقل اجرا نمی‌شود.\n" .
        "  اجرا کنید:  php integrations/woocommerce/test/payload-test.php\n");
    exit(2);
}

class LMC_Stored_Product
{
    public bool $managed = false;
    public ?int $quantity = null;
    public string $status = 'instock';
    public string $price = '1000';
    public string $backorders = 'no';
    public function get_manage_stock() { return $this->managed; }
    public function set_manage_stock($v) { $this->managed = $v; }
    public function get_stock_quantity() { return $this->quantity; }
    public function set_stock_quantity($v) { $this->quantity = $v; }
    public function get_stock_status() { return $this->status; }
    public function set_stock_status($v) { $this->status = $v; }
    public function get_backorders() { return $this->backorders; }
    public function set_backorders($v) { $this->backorders = $v; }
    public function get_regular_price() { return $this->price; }
    public function set_regular_price($v) { $this->price = $v; }
    public function save() { $GLOBALS['stock_saved'] = clone $this; $GLOBALS['stock_saves'] = ($GLOBALS['stock_saves'] ?? 0) + 1; }
}

// Pull حالا از دفتر کسر و زیر قفل مشترک با Push می‌گذرد (docs/STOCK-SYNC-PROTOCOL.md).
// این خوراک بی stockRev است، پس مسیر قدیمی (apply_legacy) را می‌سنجد؛ قفل همیشه آزاد است.
$GLOBALS['wpdb'] = new class {
    public string $prefix = 'wp_';
    public string $options = 'wp_options';
    public string $last_error = '';
    public function prepare($q, ...$a) { return vsprintf(str_replace(['%s', '%d'], ["'%s'", '%d'], $q), $a); }
    public function get_var($q) { return str_contains($q, 'GET_LOCK') ? '1' : null; }
    public function query($q) { return 1; }
    public function get_results($q, $o = null) { return []; }
};
if (!defined('ARRAY_A')) { define('ARRAY_A', 'ARRAY_A'); }
if (!function_exists('dbDelta')) { function dbDelta($sql) { return []; } }
if (!function_exists('wp_cache_delete')) { function wp_cache_delete($id, $group = '') { return true; } }
function get_post_meta($id, $key, $single = false) { return ''; }
function update_post_meta($id, $key, $value) { return true; }
function delete_post_meta($id, $key) { $GLOBALS['stock_meta_deleted'][] = $key; return true; }
function get_posts($args) { return $GLOBALS['stock_found'] ?? [42]; }
function wc_get_product($id) { return clone $GLOBALS['stock_saved']; }
function wp_parse_url($url) { return parse_url($url); }
function wp_json_encode($value, $flags = 0) { return json_encode($value, $flags); }
function wp_safe_remote_request($url, $args) {
    $GLOBALS['stock_requests'] = ($GLOBALS['stock_requests'] ?? 0) + 1;
    $GLOBALS['stock_http_calls'][] = [$url, $args['method']];
    if (str_contains($url, '/web/connection')) { throw new RuntimeException('Unexpected preflight'); }
    if (str_contains($url, '/web/store-credit')) {
        $request = json_decode($args['body'], true);
        $GLOBALS['credit_requests'][] = $request;
        if ($request['action'] === 'reserve' && !empty($GLOBALS['lost_response'])) {
            $GLOBALS['lost_response'] = false;
            return ['code'=>503,'body'=>'{}'];
        }
        return ['body'=>json_encode(['available'=>$GLOBALS['available'], 'hold'=>'hold-1','released'=>true,
            'amount'=>$request['amount'] ?? '0'])];
    }
    if (str_contains($url, '/web/credit-orders')) { return ['body' => json_encode(['invoiceId' => 'credit-id', 'number' => 'CR-1'])]; }
    if (!empty($GLOBALS['missing_discount_route']) && str_contains($url, '/web/discounted-orders')) { return ['code' => 404, 'body' => '{}']; }
    if (str_contains($url, '/web/discounted-orders')) { return ['body' => json_encode(['invoiceId' => 'free-invoice', 'number' => 'TEST-1', 'payableAmount' => '0'])]; }
    return ['body' => json_encode(['items' => $GLOBALS['stock_items'] ?? [[
        'variationId' => 'synthetic-stock', 'available' => (string) $GLOBALS['stock_available'], 'price' => null,
    ]]])];
}
function wp_remote_retrieve_response_code($response) { return $response['code'] ?? 200; }
function wp_remote_retrieve_header($response, $header) { return $response['headers'][$header] ?? ''; }
function wp_remote_retrieve_body($response) { return $response['body']; }

set_settings(['sync_stock' => 'yes', 'sync_price' => 'yes',
    'base_url' => 'https://core.example.test', 'api_key' => bin2hex(random_bytes(24))]);

// ⚠️ ستون آخر، سفارش معوق است. با `yes` یا `notify`، ووکامرس در
//    `validate_props()` وضعیت را بازمی‌سازد و موجودی صفر را
//    `onbackorder` می‌کند — `is_in_stock()` درست برمی‌گرداند و ویترین
//    کالای تمام‌شده را می‌فروشد. پس هر سه ستون بالا بی‌اثر می‌شدند.
foreach ([
    ['unmanaged zero stock', false, null, 'instock', 0, 'no'],
    ['managed zero stale status', true, 0, 'instock', 0, 'no'],
    ['positive stock stale status', true, 5, 'outofstock', 5, 'no'],
    ['unmanaged positive stock', false, null, 'instock', 5, 'no'],
    ['backorder yes must be forced off', true, 0, 'onbackorder', 0, 'yes'],
    ['backorder notify must be forced off', true, 0, 'instock', 0, 'notify'],
] as [$label, $managed, $quantity, $status, $available, $backorders]) {
    $p = new LMC_Stored_Product();
    $p->managed = $managed;
    $p->quantity = $quantity;
    $p->status = $status;
    $p->backorders = $backorders;
    $GLOBALS['stock_saved'] = $p;
    $GLOBALS['stock_available'] = $available;
    $result = LMC_Stock_Sync::run();
    $fresh = wc_get_product(42);
    assert_eq("$label persisted management", $fresh->get_manage_stock(), true);
    assert_eq("$label persisted quantity", $fresh->get_stock_quantity(), $available);
    assert_eq("$label persisted status", $fresh->get_stock_status(), $available > 0 ? 'instock' : 'outofstock');
    assert_eq("$label null price preserved", $fresh->get_regular_price(), '1000');
    assert_eq("$label backorders forced off", $fresh->get_backorders(), 'no');
    assert_eq("$label reports update", $result['updated'], 1);
    $saves = $GLOBALS['stock_saves'];
    $replay = LMC_Stock_Sync::run();
    assert_eq("$label replay is unchanged", $replay['updated'], 0);
    assert_eq("$label replay received one", $replay['received'], 1);
    assert_eq("$label replay explicitly unchanged", $replay['unchanged'], 1);
    assert_eq("$label replay does not save", $GLOBALS['stock_saves'], $saves);
}

$GLOBALS['stock_items'] = [['variationId' => 'saden-size', 'available' => '0', 'price' => '99000000']];
$result = LMC_Stock_Sync::run();
$saden = wc_get_product(42);
assert_eq('matching size updates price even at zero stock',
    [$result['updated'], $saden->get_regular_price(), $saden->get_stock_quantity(), $saden->get_stock_status()],
    [1, '9900000', 0, 'outofstock']);

// «صفر به‌روز شد» در سه حالت متفاوت؛ گزارش باید علت قابل بررسی بدهد.
$requests = $GLOBALS['stock_requests'];
set_settings(['sync_stock' => 'no']);
$disabled = LMC_Stock_Sync::run();
assert_eq('disabled stock has actionable error', str_contains($disabled['error'], 'خاموش'), true);
assert_eq('disabled stock makes no HTTP request', $GLOBALS['stock_requests'], $requests);

set_settings(['sync_stock' => 'yes', 'sync_price' => 'no', 'link_by_sku' => 'no',
    'base_url' => 'https://core.example.test', 'api_key' => bin2hex(random_bytes(24))]);
$GLOBALS['stock_items'] = [];
$empty = LMC_Stock_Sync::run();
assert_eq('empty feed has zero received', $empty['received'], 0);
assert_eq('empty page reports no new rows', str_contains(LMC_Stock_Sync::manual_summary($empty), 'سطر تازه‌ای'), true);
assert_eq('price disabled is explicit', str_contains(LMC_Stock_Sync::manual_summary($empty), 'همگام‌سازی قیمت خاموش'), true);

$GLOBALS['stock_items'] = [['variationId' => 'synthetic-stock', 'sku' => 'synthetic-sku', 'available' => '4', 'price' => null]];
$GLOBALS['stock_found'] = [];
$saves = $GLOBALS['stock_saves'];
$unmapped = LMC_Stock_Sync::run();
assert_eq('unmapped feed received one', $unmapped['received'], 1);
assert_eq('unmapped feed reports skipped', $unmapped['skipped'], 1);
assert_eq('unmapped is not already equal', $unmapped['unchanged'], 0);
assert_eq('unmapped makes no product save', $GLOBALS['stock_saves'], $saves);
assert_eq('unmapped explains SKU check', str_contains(LMC_Stock_Sync::manual_summary($unmapped), 'SKU دقیق'), true);
assert_eq('disabled SKU linking is explicit', str_contains(LMC_Stock_Sync::manual_summary($unmapped), 'اتصال اولیه با SKU خاموش'), true);
$GLOBALS['stock_items'] = [['sku' => 'synthetic-sku']];
$invalid = LMC_Stock_Sync::run();
assert_eq('invalid feed item counted', $invalid['invalid'], 1);
assert_eq('invalid feed item not matched', $invalid['updated'] + $invalid['unchanged'], 0);

// Core قدیمی نباید تخفیف ناشناخته را حذف و قیمت اصلی را ثبت کند.
$cap_payload = ['branchId' => 'b-uuid', 'warehouseId' => 'w-uuid',
    'lines' => [['sku' => 'FREE-SKU', 'qty' => '1', 'unitPrice' => '4500000', 'discountAmount' => '4500000']]];
$GLOBALS['missing_discount_route'] = true;
$blocked_order = new WC_Order();
$blocked_order->id = 2001;
$blocked_order->update_meta_data(LMC_Order_Sync::META_PAID, 'yes');
$blocked_order->update_meta_data(LMC_Order_Sync::META_PAYLOAD, $cap_payload);
$blocked_order->update_meta_data(LMC_Order_Sync::META_LINES, [1 => 1]);
$GLOBALS['lmc_test_orders'][2001] = $blocked_order;
$GLOBALS['stock_http_calls'] = [];
LMC_Order_Sync::send(2001);
assert_eq('مسیر قدیمی جایگزین نمی‌شود', array_column($GLOBALS['stock_http_calls'], 1), ['POST']);
assert_eq('ناسازگاری Core فاکتور موفق وانمود نمی‌شود', $blocked_order->get_meta(LMC_Order_Sync::META_INVOICE), '');
$GLOBALS['missing_discount_route'] = false;
$GLOBALS['stock_http_calls'] = [];
// A corrected permanent capability error is reopened by the manual retry path.
LMC_Order_Sync::retry($blocked_order);
assert_eq('ارسال تخفیف مستقیم است', array_column($GLOBALS['stock_http_calls'], 1), ['POST']);
assert_eq('تخفیف هرگز به مسیر قدیمی ارسال نمی‌شود', str_ends_with($GLOBALS['stock_http_calls'][0][0], '/web/discounted-orders'), true);
assert_eq('پاسخ مسیر سازگار ثبت می‌شود', $blocked_order->get_meta(LMC_Order_Sync::META_INVOICE), 'free-invoice');

$credit = new WC_Order();
$credit->id = 2101;
$credit->status = 'on-hold';
$credit->method = 'lmc_credit';
$credit->items = [1 => new WC_Order_Item_Product('CREDIT-SKU', 1, '100000')];
$credit->total = '100000';
$credit->phone = '09120000000';
$GLOBALS['lmc_test_orders'][2101] = $credit;
$GLOBALS['stock_http_calls'] = [];
LMC_Order_Sync::send(2101);
assert_eq('درخواست اعتبار در انتظار بررسی', count($GLOBALS['stock_http_calls']), 0);
$credit->update_meta_data('_lmc_credit_requested', 'yes');
$changed = clone $credit;
$changed->id = 2102;
LMC_Order_Sync::snapshot($changed);
$changed->phone = '09129999999';
$GLOBALS['lmc_test_orders'][2102] = $changed;
LMC_Order_Sync::send(2102);
assert_eq('تغییر شماره پس از درخواست نمی‌تواند از اعتبار قبلی استفاده کند', count($GLOBALS['stock_http_calls']), 0);
assert_eq('سفارش تغییر یافته در انتظار تطبیق می‌ماند', $changed->get_meta(LMC_Order_Sync::META_STOPPED), 'yes');
LMC_Order_Sync::send(2101);
LMC_Order_Sync::send(2101);
assert_eq('اعتبار تنها از مسیر مجاز', str_ends_with($GLOBALS['stock_http_calls'][0][0], '/web/credit-orders'), true);
assert_eq('ارسال یک بار', count($GLOBALS['stock_http_calls']), 1);
assert_eq('تکمیل پرداخت پس از دریافت شناسه فاکتور', [$credit->status, $credit->get_meta(LMC_Order_Sync::META_INVOICE)], ['processing', 'credit-id']);
