<?php
/**
 * صفحه تنظیمات افزونه.
 *
 * ── چرا شعبه و انبار Dropdown‌اند و نه یک فیلد متنی ─────────────────
 *
 * شناسه‌ها UUID‌اند. خواستن یک UUID از مالک فروشگاه یعنی یک اشتباه
 * کپی‌کردن که تا اولین سفارش پیدا نمی‌شود — و آن‌وقت پیامش «به این
 * شعبه دسترسی ندارید» است، که هیچ‌کس از رویش نمی‌فهمد یک حرف جا
 * افتاده. فهرست از خودِ سامانه گرفته می‌شود (`GET /branches`)، یعنی
 * دقیقاً همان چیزی که سرور بعداً می‌پذیرد.
 *
 * ── کلید API نمایش داده نمی‌شود ─────────────────────────────────────
 *
 * فیلد کلید همیشه خالی نشان داده می‌شود و خالی‌ماندنش یعنی «دست
 * نخورد». نشان‌دادن کلید ذخیره‌شده در HTML یعنی هر کسی که به صفحه
 * تنظیمات دسترسی دارد — یا هر افزونه‌ای که DOM را می‌خواند — آن را
 * دارد. صفحه‌ای که راز را نمایش دهد، خودش یک نشت است.
 */

if (!defined('ABSPATH')) {
    exit;
}

class LMC_Settings
{
    const PAGE = 'labelmod-connector';

    public static function init(): void
    {
        add_action('admin_menu', [__CLASS__, 'menu']);
        add_action('admin_enqueue_scripts', static function ($hook) {
            if ($hook === 'woocommerce_page_' . self::PAGE) {
                wp_enqueue_script('lmc-stock-scan', plugins_url('stock-scan.js', dirname(__DIR__) . '/labelmod-connector.php'), [], LMC_VERSION, true);
                wp_enqueue_style('lmc-settings', plugins_url('settings.css', dirname(__DIR__) . '/labelmod-connector.php'), [], LMC_VERSION);
            }
        });
        add_action('admin_post_lmc_save_settings', [__CLASS__, 'save']);
    }

    public static function menu(): void
    {
        add_submenu_page(
            'woocommerce',
            __('اتصال لیبل مد', 'labelmod-connector'),
            __('اتصال لیبل مد', 'labelmod-connector'),
            'manage_woocommerce',
            self::PAGE,
            [__CLASS__, 'render']
        );
    }

    public static function save(): void
    {
        if (!current_user_can('manage_woocommerce')) {
            wp_die(esc_html__('دسترسی ندارید.', 'labelmod-connector'));
        }
        check_admin_referer('lmc_save_settings');

        $old = lmc_settings();
        $new = $old;

        // آدرس: فقط HTTPS، و بدون اسلش پایانی تا با `/api` جوش
        // نخورد به «//api».
        $base = isset($_POST['base_url']) ? esc_url_raw(wp_unslash($_POST['base_url']), ['https']) : '';
        $new['base_url'] = untrailingslashit($base);

        // کلید خالی یعنی «دست نخورد» — نه «پاکش کن». پاک‌کردن راه
        // خودش را دارد (تیک زیرش).
        $key = isset($_POST['api_key']) ? trim((string) wp_unslash($_POST['api_key'])) : '';
        if ($key !== '') {
            $new['api_key'] = sanitize_text_field($key);
        }
        if (!empty($_POST['clear_key'])) {
            $new['api_key'] = '';
        }

        foreach (['branch_id', 'warehouse_id'] as $field) {
            $new[$field] = isset($_POST[$field])
                ? sanitize_text_field(wp_unslash($_POST[$field]))
                : '';
        }

        $unit = isset($_POST['currency_unit']) ? sanitize_text_field(wp_unslash($_POST['currency_unit'])) : 'toman';
        $new['currency_unit'] = in_array($unit, ['toman', 'rial'], true) ? $unit : 'toman';

        $new['payment_map'] = isset($_POST['payment_map'])
            ? sanitize_textarea_field(wp_unslash($_POST['payment_map']))
            : '';

        $new['sync_stock']   = empty($_POST['sync_stock']) ? 'no' : 'yes';
        $new['sync_price']   = empty($_POST['sync_price']) ? 'no' : 'yes';
        $new['link_by_sku']  = empty($_POST['link_by_sku']) ? 'no' : 'yes';
        $new['sync_instore'] = empty($_POST['sync_instore']) ? 'no' : 'yes';
        $new['debug_log']    = empty($_POST['debug_log']) ? 'no' : 'yes';

        $list = isset($_POST['price_list'])
            ? sanitize_text_field(wp_unslash($_POST['price_list']))
            : 'default';
        $new['price_list'] = $list === '' ? 'default' : $list;

        update_option(LMC_OPTION, $new);
        foreach (['base_url', 'api_key', 'branch_id', 'warehouse_id'] as $field) {
            if ($old[$field] !== $new[$field]) {
                LMC_Diagnostics::check();
                break;
            }
        }

        // انبار عوض شد؟ مکان‌نما دیگر معنا ندارد — به انبار قبلی
        // اشاره می‌کرد و نگه‌داشتنش یعنی موجودی انبار تازه ناقص بیاید.
        if ($new['warehouse_id'] !== $old['warehouse_id']) {
            delete_option(LMC_Stock_Sync::CURSOR_OPTION);
        }

        // فهرست قیمت هم همین‌طور: مکان‌نما فقط تغییرات موجودی را دنبال
        // می‌کند، پس کالایی که فقط قیمتش در فهرست تازه فرق دارد هرگز
        // دوباره نمی‌آمد و ویترین با قیمت فهرست قبلی می‌ماند.
        if (($new['price_list'] ?? '') !== ($old['price_list'] ?? '')) {
            delete_option(LMC_Stock_Sync::CURSOR_OPTION);
        }

        // شعبه عوض شد؟ مکان‌نمای خرید حضوری به شعبه قبلی اشاره می‌کرد.
        if ($new['branch_id'] !== $old['branch_id']) {
            delete_option(LMC_Instore::CURSOR_OPTION);
            delete_option(LMC_Instore::CURSOR_ID);
            delete_option(LMC_Instore::CHECKPOINT);
        }

        wp_safe_redirect(add_query_arg('lmc_msg', 'saved', admin_url('admin.php?page=' . self::PAGE . '&lmc_section=store')));
        exit;
    }

    public static function render(): void
    {
        if (!current_user_can('manage_woocommerce')) {
            return;
        }
        $s = lmc_settings();

        $sections = [
            'overview' => ['dashboard', 'وضعیت و همگام‌سازی'],
            'store' => ['admin-settings', 'تنظیمات فروشگاه'],
        ];
        if (LMC_Push_Secret_Settings::allowed()) {
            $sections['live'] = ['update', 'ارسال لحظه‌ای'];
        }
        $sections['unlinked'] = ['products', 'کالاهای متصل‌نشده'];
        $sections['holds'] = ['backup', 'مغایرت موجودی'];
        $default = $s['base_url'] === '' || $s['api_key'] === '' ? 'store' : 'overview';
        $requested = isset($_GET['lmc_section']) ? sanitize_key(wp_unslash($_GET['lmc_section'])) : $default;
        $section = array_key_exists($requested, $sections) ? $requested : $default;
        echo '<div class="wrap lmc-admin" dir="rtl"><header class="lmc-hero"><span class="dashicons dashicons-store" aria-hidden="true"></span><h1>اتصال لیبل مد</h1><span class="lmc-version" dir="ltr">v' . esc_html(LMC_VERSION) . '</span></header><hr class="wp-header-end">';
        self::notices();
        echo '<nav class="lmc-navigation" aria-label="بخش‌های اتصال">';
        foreach ($sections as $key => [$icon, $label]) {
            $url = add_query_arg('lmc_section', $key, admin_url('admin.php?page=' . self::PAGE));
            echo '<a href="' . esc_url($url) . '"' . ($section === $key ? ' aria-current="page"' : '') . '><span class="dashicons dashicons-' . esc_attr($icon) . '" aria-hidden="true"></span>' . esc_html($label) . '</a>';
        }
        echo '</nav>';
        if ($section === 'store') {
            self::store_form($s);
        } elseif ($section === 'live') {
            echo '<section class="lmc-card">';
            LMC_Push_Secret_Settings::render();
            echo '</section>';
        } elseif ($section === 'unlinked') {
            require_once LMC_PATH . 'includes/class-lmc-unlinked-products.php';
            LMC_Unlinked_Products::render();
        } elseif ($section === 'holds') {
            self::holds_panel();
        } else {
            self::overview($s);
        }
        echo '</div>';
    }

    private static function store_form(array $s): void
    {
        echo '<section class="lmc-card"><h2>اتصال به حسابداری</h2>';
        self::connection_box($s);
        echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
        wp_nonce_field('lmc_save_settings');
        echo '<input type="hidden" name="action" value="lmc_save_settings">';
        echo '<table class="form-table" role="presentation">';

        self::row(
            __('آدرس سامانه', 'labelmod-connector'),
            '<input type="url" name="base_url" class="regular-text" dir="ltr" value="'
                . esc_attr($s['base_url']) . '" placeholder="https://shop.example.com">',
            __('همان دامنه‌ای که پنل لیبل مد رویش باز می‌شود — بدون /api در انتها.', 'labelmod-connector')
        );

        $key_note = $s['api_key'] === ''
            ? __('هنوز کلیدی ذخیره نشده است.', 'labelmod-connector')
            : __('کلیدی ذخیره شده است. برای تغییر، کلید تازه را بنویسید؛ خالی گذاشتن یعنی دست‌نخورده بماند.', 'labelmod-connector');
        self::row(
            __('کلید API', 'labelmod-connector'),
            '<input type="password" name="api_key" class="regular-text" dir="ltr" autocomplete="new-password" value="">'
                . '<p><label><input type="checkbox" name="clear_key" value="1"> '
                . esc_html__('کلید ذخیره‌شده پاک شود', 'labelmod-connector') . '</label></p>',
            $key_note . ' ' . __('مسیر ساخت کلید در پنل حسابداری ← تنظیمات ← اتصال ووکامرس است.', 'labelmod-connector')
        );

        echo '</table><h3 class="lmc-section-heading">شعبه و فروش</h3><table class="form-table" role="presentation">';

        [$branches, $scope_error] = self::fetch_scope();
        self::row(
            __('شعبه', 'labelmod-connector'),
            self::branch_select($branches, $s['branch_id'], $scope_error),
            __('فاکتور سایت به این شعبه می‌خورد.', 'labelmod-connector')
        );
        self::row(
            __('انبار', 'labelmod-connector'),
            self::warehouse_select($branches, $s['branch_id'], $s['warehouse_id'], $scope_error),
            __('کالا از این انبار خارج می‌شود و موجودی سایت از همین‌جا می‌آید.', 'labelmod-connector')
        );

        self::row(
            __('واحد پول سایت', 'labelmod-connector'),
            '<label><input type="radio" name="currency_unit" value="toman" '
                . checked($s['currency_unit'], 'toman', false) . '> '
                . esc_html__('تومان', 'labelmod-connector') . '</label> &nbsp; '
                . '<label><input type="radio" name="currency_unit" value="rial" '
                . checked($s['currency_unit'], 'rial', false) . '> '
                . esc_html__('ریال', 'labelmod-connector') . '</label>',
            __('⚠️ سامانه لیبل مد ریال نگه می‌دارد. اگر این گزینه غلط باشد، همه مبالغ یک صفر کم یا زیاد می‌گیرند.', 'labelmod-connector')
        );

        self::row(
            __('نگاشت درگاه پرداخت', 'labelmod-connector'),
            '<textarea name="payment_map" rows="4" class="large-text" dir="ltr">'
                . esc_textarea($s['payment_map']) . '</textarea>',
            __('هر درگاه در یک خط، مانند zarinpal=gateway. برای cod روش واقعی دریافت را بنویسید. فروش شاپینو خودکار در حساب «مطالبات از شاپینو» ثبت می‌شود.', 'labelmod-connector')
        );

        echo '</table><h3 class="lmc-section-heading">تنظیمات همگام‌سازی</h3><table class="form-table" role="presentation">';

        self::row(
            __('همگام‌سازی موجودی', 'labelmod-connector'),
            '<label><input type="checkbox" name="sync_stock" value="1" '
                . checked($s['sync_stock'], 'yes', false) . '> '
                . esc_html__('موجودی سایت هر ۱۵ دقیقه از انبار به‌روز شود', 'labelmod-connector') . '</label>',
            __('موجودی هر تنوع از انبار انتخاب‌شده دریافت می‌شود.', 'labelmod-connector')
        );

        self::row(
            __('همگام‌سازی قیمت', 'labelmod-connector'),
            '<label><input type="checkbox" name="sync_price" value="1" '
                . checked($s['sync_price'], 'yes', false) . '> '
                . esc_html__('قیمت کالاهای سایت از حسابداری به‌روز شود', 'labelmod-connector') . '</label>',
            __('قیمت اصلی از فهرست انتخاب‌شده می‌آید. قیمت فروش ویژه را در ووکامرس مدیریت کنید.', 'labelmod-connector')
        );

        self::row(
            __('فهرست قیمت', 'labelmod-connector'),
            '<input type="text" name="price_list" class="regular-text" dir="ltr" value="'
                . esc_attr($s['price_list']) . '">',
            __('کدام فهرست قیمت به سایت برود. پیش‌فرض «default» — اگر قیمت آنلاین جدا دارید، کد همان فهرست را بنویسید.', 'labelmod-connector')
        );

        self::row(
            __('اتصال اولیه با SKU', 'labelmod-connector'),
            '<label><input type="checkbox" name="link_by_sku" value="1" '
                . checked($s['link_by_sku'], 'yes', false) . '> '
                . esc_html__('کالاهایی که هنوز کلید اتصال ندارند، یک بار با SKU پیدا شوند', 'labelmod-connector') . '</label>',
            __('برای هر سایز و رنگ، SKU همان تنوع را در ووکامرس وارد کنید.', 'labelmod-connector')
        );

        self::row(
            __('خریدهای حضوری در حساب کاربری', 'labelmod-connector'),
            '<label><input type="checkbox" name="sync_instore" value="1" '
                . checked($s['sync_instore'], 'yes', false) . '> '
                . esc_html__('خرید حضوری مشتری در حساب کاربری سایت دیده شود', 'labelmod-connector') . '</label>',
            __('سیستم با شمارهٔ موبایل، حساب مشتری را پیدا می‌کند یا برای او حساب می‌سازد. این نمایش روی موجودی و فروش سایت اثری ندارد.', 'labelmod-connector')
        );

        self::row(
            __('لاگ عیب‌یابی', 'labelmod-connector'),
            '<label><input type="checkbox" name="debug_log" value="1" '
                . checked($s['debug_log'], 'yes', false) . '> '
                . esc_html__('در ووکامرس ← وضعیت ← گزارش‌ها ثبت شود', 'labelmod-connector') . '</label>',
            __('کلید API هرگز در لاگ نمی‌نشیند.', 'labelmod-connector')
        );

        echo '</table>';
        submit_button(__('ذخیره', 'labelmod-connector'));
        echo '</form></section>';
    }

    private static function overview(array $s): void
    {
        echo '<div class="lmc-layout"><section class="lmc-card"><h2>موجودی و قیمت سایت</h2>';
        self::connection_box($s);
        echo '<dl class="lmc-sync-summary">';
        foreach (['موجودی دوره‌ای' => $s['sync_stock'] === 'yes' ? 'هر ۱۵ دقیقه' : 'خاموش',
            'قیمت سایت' => $s['sync_price'] === 'yes' ? 'از حسابداری' : 'خاموش',
            'اتصال اولیهٔ تنوع' => $s['link_by_sku'] === 'yes' ? 'با SKU' : 'دستی'] as $label => $value) {
            echo '<div><dt>' . esc_html($label) . '</dt><dd>' . esc_html($value) . '</dd></div>';
        }
        echo '</dl>';
        // همگام‌سازی دستی — فرم جدا، چون یک عمل است نه یک تنظیم.
        echo '<form id="lmc-stock-scan" method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
        wp_nonce_field('lmc_sync_now');
        echo '<input type="hidden" name="action" value="lmc_sync_now">';
        submit_button(__('همگام‌سازی کامل موجودی', 'labelmod-connector'), 'primary', 'submit', false);
        echo ' <span class="description">'
            . esc_html__('با یک کلیک همهٔ رنگ‌ها و سایزها بررسی می‌شوند.', 'labelmod-connector')
            . '</span></form>';

        $scan = get_option(LMC_Stock_Sync::CURSOR_OPTION, []);
        $status = !empty($scan['report']) ? LMC_Stock_Sync::scan_message($scan) : '';
        echo '<p id="lmc-stock-progress" role="status" aria-live="polite">' . esc_html($status) . '</p>';
        echo '</section><section class="lmc-card">';
        LMC_Diagnostics::render();
        echo '</section></div>';
    }

    private static function holds_panel(): void
    {
        echo '<section class="lmc-card lmc-holds">';
        self::stuck_holds();
        echo '</section><details class="lmc-card"><summary>بازنشانی پس از بازیابی بکاپ</summary>';
        // بازنشانی صریح واترمارک (docs/STOCK-SYNC-PROTOCOL.md): فقط پس از بازیابی Core از بکاپ
        // قدیمی‌تر. کسرهای محلی پاک نمی‌شوند و عکس بی واترمارک باز پذیرفته نمی‌شود.
        echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
        wp_nonce_field('lmc_stock_reset');
        echo '<input type="hidden" name="action" value="lmc_stock_reset">';
        echo '<label>' . esc_html__('زمان بکاپ بازیابی‌شده (UTC، اختیاری):', 'labelmod-connector')
            . ' <input type="datetime-local" name="lmc_restore_point" step="1"></label> ';
        submit_button(__('بازنشانی واترمارک موجودی', 'labelmod-connector'), 'secondary', 'submit', false);
        echo ' <span class="description">'
            . esc_html__('فقط پس از بازیابی سامانه از بکاپ قدیمی‌تر.', 'labelmod-connector')
            . '</span></form>';

        echo '</details>';
    }

    private static function holds_url(string $bucket, int $page = 1): string
    {
        return add_query_arg(['bucket' => $bucket, 'pno' => $page],
            admin_url('admin.php?page=labelmod-connector&lmc_section=holds')) . '#lmc-stuck';
    }

    private static function review_time(int $stamp): string
    {
        return $stamp > 0 ? wp_date('Y/m/d H:i', $stamp) : 'هنوز ثبت نشده';
    }

    private static function stuck_holds(): void
    {
        $bucket = is_string($_GET['bucket'] ?? null) ? sanitize_key(wp_unslash($_GET['bucket'])) : 'review';
        $page = is_scalar($_GET['pno'] ?? null) ? max(1, min(10000000, (int) $_GET['pno'])) : 1;
        $labels = ['review' => 'نیازمند بررسی', 'waiting' => 'منتظر تطبیق', 'hidden' => 'اعلان‌های مخفی', 'history' => 'سابقهٔ رسیدگی'];
        if (!isset($labels[$bucket])) { $bucket = 'review'; }
        $can_review = (bool) get_option(LMC_Stock_Review::VERSION);
        try {
            $counts = LMC_Stock_Review::counts();
            $epoch = LMC_Stock_Ledger::epoch();
            $pages = max(1, (int) ceil(($counts[$bucket] ?? 0) / LMC_Stock_Review::PAGE_SIZE));
            if ($bucket === 'history') {
                $rows = $can_review ? LMC_Stock_Review::history($page) : [];
                $next = count($rows) > LMC_Stock_Review::PAGE_SIZE;
                if ($next) { array_pop($rows); }
            } else {
                $page = min($pages, $page);
                $rows = LMC_Stock_Review::page($bucket, $page);
                $next = $page < $pages;
            }
        } catch (Throwable $e) {
            echo '<p id="lmc-stuck">فهرست کسرها خوانده نشد. صفحه را دوباره بارگیری کنید.</p>';
            return;
        }
        echo '<h2 id="lmc-stuck">رسیدگی به کسرهای بیش از یک ساعت</h2>';
        if (!$can_review) {
            echo '<p role="alert">ثبت سابقه آماده نیست. پس از بررسی دسترسی پایگاه داده، صفحه را تازه کنید.</p>';
        }
        $feed = get_option(LMC_Stock_Review::FEED, []);
        if (($feed['scope'] ?? '') !== LMC_Stock_Review::scope()) { $feed = []; }
        echo '<p>آخرین دریافت موفق صفحهٔ موجودی از حسابداری ' . esc_html(self::review_time((int) ($feed['success'] ?? 0))) . '</p>';
        if ($feed && !$feed['ok']) {
            echo '<p role="alert">' . esc_html($feed['cause'] . ' ' . self::review_time($feed['at'])) . '</p>';
        }
        echo '<nav class="lmc-review-tabs" aria-label="فهرست کسرها">';
        foreach ($labels as $key => $title) {
            echo '<a href="' . esc_url(self::holds_url($key)) . '"' . ($bucket === $key ? ' aria-current="page"' : '') . '>'
                . esc_html($title . (isset($counts[$key]) ? ' (' . number_format_i18n($counts[$key]) . ')' : '')) . '</a>';
        }
        echo '</nav>';
        if ($page > 1 || $next) {
            echo '<nav class="lmc-review-tabs" aria-label="صفحه‌های کسرها">';
            if ($page > 1) { echo '<a href="' . esc_url(self::holds_url($bucket, $page - 1)) . '">قبلی</a>'; }
            echo '<span>صفحهٔ ' . esc_html(number_format_i18n($page) . ($bucket === 'history' ? '' : ' از ' . number_format_i18n($pages))) . '</span>';
            if ($next) { echo '<a href="' . esc_url(self::holds_url($bucket, $page + 1)) . '">بعدی</a>'; }
            echo '</nav>';
        }
        if (!$rows) { echo '<p>در این بخش موردی وجود ندارد.</p>'; return; }
        if ($bucket === 'history') {
            $actions = ['hide' => 'مخفی کردن اعلان', 'show' => 'بازگرداندن اعلان', 'verify' => 'درخواست بررسی'];
            echo '<p>تصمیم رهاسازی و دلیل آن نیز در یادداشت خصوصی سفارش ثبت می‌شود.</p><ol>';
            foreach ($rows as $r) {
                echo '<li>' . esc_html(sprintf('%s · کاربر %d · %s · سفارش %d · قلم %d · کالا %d · تعداد %d',
                    self::review_time((int) $r['logged_at']), $r['actor'], $actions[$r['decision']] ?? 'بررسی',
                    $r['order_id'], $r['item_id'], $r['product_id'], $r['qty'])) . '</li>';
            }
            echo '</ol>';
            return;
        }
        if ($bucket === 'review') {
            echo '<p>«تطبیق انتخاب‌ها» خروج کالا را برای همهٔ اقلام فاکتورشدهٔ سفارش‌های انتخابی بررسی می‌کند. '
                . 'مغایرت تعداد و تغییر دستی را جداگانه بررسی کنید. فقط اگر ثبت خروج را تأیید کرده‌اید یا مطمئنید کسر انجام نشده، با ذکر دلیل «رها کن» را بزنید.</p>';
        } elseif ($bucket === 'waiting') {
            echo '<p>درخواست رهاسازی قبلاً ثبت شده است. دریافت موجودی تازه در نوبت‌های همگام‌سازی تکرار می‌شود.</p>';
        } else {
            echo '<p>مخفی کردن فقط هشدار را برمی‌دارد. تطبیق معمول حسابداری همچنان ادامه دارد.</p>';
        }
        if ($can_review) {
            echo '<form id="lmc-review" class="lmc-review-tabs" method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
            wp_nonce_field('lmc_hold_review');
            echo '<input type="hidden" name="action" value="lmc_hold_review"><input type="hidden" name="bucket" value="' . esc_attr($bucket)
                . '"><input type="hidden" name="pno" value="' . esc_attr((string) $page) . '">';
            if ($bucket !== 'hidden') {
                echo '<button class="button button-primary" name="decision" value="verify">تطبیق انتخاب‌ها</button>';
            }
            if ($bucket !== 'waiting') {
                echo $bucket === 'hidden' ? '<button class="button" name="decision" value="show">بازگرداندن اعلان</button>'
                    : '<button class="button" name="decision" value="hide">فقط حذف اعلان</button><span>موجودی تغییر نمی‌کند.</span>';
            }
            echo '</form>';
        }
        echo '<table class="widefat striped lmc-review-table"><thead><tr><th>سفارش و قلم</th><th>کالا و تعداد</th><th>وضعیت</th><th>رسیدگی</th></tr></thead><tbody>';
        foreach ($rows as $r) {
            $pending = $bucket === 'waiting';
            $o = wc_get_order($r['order_id']);
            $invoice = $o ? (string) $o->get_meta(LMC_Order_Sync::META_NUMBER) : '';
            $pid = (int) $r['product_id'];
            $product = wc_get_product($pid);
            $linked = $product && get_post_meta($pid, LMC_Stock_Sync::META_KEY, true);
            $status = [0 => 'کسر در سایت را بررسی کنید', 1 => 'منتظر تأیید خروج از انبار', 2 => 'تغییر دستی تعداد را بررسی کنید'];
            $label = $pending ? 'منتظر موجودی تازه از ' . self::review_time((int) floor($r['release_after'] / 1000))
                : ($status[$r['confirmed']] ?? 'نیازمند بررسی');
            if (!$pending && (int) $r['confirmed'] === 1 && (!$o || !$o->get_meta(LMC_Order_Sync::META_INVOICE))) {
                $label = 'شناسهٔ فاکتور حسابداری در سفارش ثبت نشده است.';
            }
            $id = $r['order_id'] . '-' . $r['item_id'];
            echo '<tr><td>';
            if ($can_review) {
                echo '<input form="lmc-review" type="checkbox" name="selected[' . esc_attr($id) . ']" value="'
                    . esc_attr(LMC_Stock_Review::token($r)) . '" aria-label="انتخاب سفارش و قلم ' . esc_attr($id) . '"> ';
            }
            $title = esc_html('#' . $r['order_id'] . ' · قلم ' . $r['item_id']);
            echo $o ? '<a href="' . esc_url($o->get_edit_order_url()) . '">' . $title . '</a>' : $title;
            echo '<br>' . esc_html($invoice !== '' ? 'فاکتور ' . $invoice : 'بدون شمارهٔ فاکتور') . '</td><td>'
                . esc_html('کالا ' . $pid . ' · تعداد ' . $r['qty']) . '<br><bdi>' . esc_html($product ? $product->get_sku() : '') . '</bdi></td><td>'
                . esc_html($label);
            if (!$linked) {
                echo '<br><a href="' . esc_url(admin_url('admin.php?page=labelmod-connector&lmc_section=unlinked')) . '">اتصال تنوع را در کالاهای بدون اتصال بررسی کنید</a>';
            }
            $issue = LMC_Stock_Review::last_issue($r);
            if ($issue) { echo '<br>' . esc_html(self::review_time($issue['at']) . ' · ' . $issue['message']); }
            echo '</td><td>';
            if ($bucket === 'hidden') { echo 'برای رسیدگی، اعلان را بازگردانید.</td></tr>'; continue; }
            echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
            wp_nonce_field('lmc_stock_release');
            echo '<input type="hidden" name="action" value="lmc_stock_release">'
                . '<input type="hidden" name="lmc_review_token" value="' . esc_attr(LMC_Stock_Review::token($r)) . '">'
                . '<input type="hidden" name="lmc_order" value="' . esc_attr((string) $r['order_id']) . '">'
                . '<input type="hidden" name="lmc_item" value="' . esc_attr((string) $r['item_id']) . '">'
                // نسخهٔ همین سطر؛ اگر تا ارسال فرم عوض شود (کسر تازه‌تر)، رها کردن رد می‌شود.
                . '<input type="hidden" name="lmc_qty" value="' . esc_attr((string) $r['qty']) . '">'
                . '<input type="hidden" name="lmc_confirmed" value="' . esc_attr((string) $r['confirmed']) . '">'
                . '<input type="hidden" name="lmc_created" value="' . esc_attr((string) $r['created_at']) . '">'
                . '<input type="hidden" name="lmc_ack_rev" value="' . esc_attr($r['ack_rev'] === null ? '' : (string) $r['ack_rev']) . '">'
                . '<input type="hidden" name="lmc_ack_epoch" value="' . esc_attr($r['ack_epoch'] === null ? '' : (string) $r['ack_epoch']) . '">'
                // دورهٔ واترمارکی که این صفحه در آن ساخته شد؛ پس از «بازنشانی» این فرم کهنه است.
                . '<input type="hidden" name="lmc_epoch" value="' . esc_attr((string) $epoch) . '">';
            if ($pending) {
                echo '<input type="hidden" name="lmc_reason" value="پیگیری درخواست ثبت‌شده">';
            } else {
                echo '<input type="text" name="lmc_reason" maxlength="200" required aria-label="دلیل رهاسازی" placeholder="'
                    . esc_attr__('دلیل (مثلاً «در حسابداری ثبت شد»)', 'labelmod-connector') . '"> ';
            }
            submit_button($pending ? __('تطبیق دوباره', 'labelmod-connector') : __('رها کن', 'labelmod-connector'),
                'secondary small', 'submit', false);
            echo '</form></td></tr>';
        }
        echo '</tbody></table>';
    }

    /** پیام‌های بعد از ذخیره و همگام‌سازی. */
    private static function notices(): void
    {
        $msg = isset($_GET['lmc_msg']) ? sanitize_text_field(wp_unslash($_GET['lmc_msg'])) : '';
        if ($msg === 'saved') {
            echo '<div class="notice notice-success"><p>'
                . esc_html__('تنظیمات ذخیره شد.', 'labelmod-connector') . '</p></div>';
        } elseif ($msg === 'hold_pending') {
            $detail = sanitize_text_field(rawurldecode(wp_unslash($_GET['lmc_detail'] ?? '')));
            echo '<div class="notice notice-warning"><p>' . esc_html($detail) . '</p></div>';
        } elseif ($msg === 'synced') {
            $n = isset($_GET['lmc_count']) ? (int) $_GET['lmc_count'] : 0;
            $detail = isset($_GET['lmc_detail'])
                ? sanitize_text_field(rawurldecode(wp_unslash($_GET['lmc_detail']))) : '';
            printf(
                '<div class="notice notice-success"><p>%s</p></div>',
                esc_html($detail !== '' ? $detail : sprintf(
                    /* translators: %d: تعداد کالاهای به‌روزشده */
                    __('همگام‌سازی انجام شد — %d کالا به‌روز شد.', 'labelmod-connector'),
                    $n
                ))
            );
        } elseif ($msg === 'sync_failed') {
            $detail = isset($_GET['lmc_detail'])
                ? sanitize_text_field(rawurldecode(wp_unslash($_GET['lmc_detail'])))
                : '';
            printf(
                '<div class="notice notice-error"><p>%s</p></div>',
                esc_html(sprintf(
                    /* translators: %s: پیام خطا */
                    __('همگام‌سازی ناموفق بود: %s', 'labelmod-connector'),
                    $detail
                ))
            );
        }
    }

    /**
     * وضعیت اتصال — پیش از هر چیز دیگر.
     *
     * بدون این، تنها راه فهمیدن «آیا کلید کار می‌کند» یک سفارش واقعی
     * بود — یعنی اولین خبر از پیکربندی غلط، یک سفارش گم‌شده.
     */
    private static function connection_box(array $s): void
    {
        if ($s['base_url'] === '' || $s['api_key'] === '') {
            echo '<div class="notice notice-warning inline"><p>'
                . esc_html__('هنوز وصل نشده: آدرس سامانه و کلید API را وارد کنید.', 'labelmod-connector')
                . '</p></div>';
            return;
        }

        $status = LMC_Diagnostics::status();
        if (!$status) {
            echo '<p>بررسی روزانهٔ اتصال هنوز برای این تنظیمات اجرا نشده است.</p>';
            return;
        }
        if ($status['overdue']) {
            echo '<p>' . esc_html('بیش از یک روز از آخرین بررسی گذشته است. زمان‌بند وردپرس را بررسی کنید. آخرین تلاش ' . wp_date('Y/m/d H:i', $status['time'])) . '</p>';
            return;
        }
        $label = $status['ok']
            ? ($status['discount'] ? 'اتصال و پشتیبانی تخفیف تأیید شد.' : 'اتصال برقرار است. پشتیبانی تخفیف تأیید نشد.')
            : 'بررسی اتصال ناموفق بود. برای جزئیات، تست اتصال را اجرا کنید.';
        echo '<p>' . esc_html($label . ' آخرین بررسی ' . wp_date('Y/m/d H:i', $status['time'])) . '</p>';
    }

    /**
     * شعبه‌ها و انبارهایشان، با Cache کوتاه.
     *
     * ۶۰ ثانیه عمدی است: صفحه تنظیمات چند بار در یک بازدید رندر
     * می‌شود (جعبه وضعیت، Dropdown شعبه، Dropdown انبار) و بدون
     * Cache هر بار یک درخواست شبکه می‌خورد.
     *
     * @return array{0:array,1:string} فهرست شعبه‌ها و پیام خطا
     */
    private static function fetch_scope(): array
    {
        static $cache = null;
        if ($cache !== null) {
            return $cache;
        }

        $res = LMC_Client::get('/branches');
        if (is_wp_error($res)) {
            $cache = [[], $res->get_error_message()];
            return $cache;
        }

        $branches = isset($res['branches']) && is_array($res['branches']) ? $res['branches'] : [];
        $cache = [$branches, ''];
        return $cache;
    }

    private static function branch_select(array $branches, string $selected, string $error): string
    {
        if ($error !== '' && !$branches) {
            return '<input type="hidden" name="branch_id" value="' . esc_attr($selected) . '">'
                . '<em>' . esc_html__('تا وقتی اتصال برقرار نشود، فهرست شعبه‌ها نمی‌آید.', 'labelmod-connector') . '</em>';
        }

        $html = '<select name="branch_id"><option value="">—</option>';
        foreach ($branches as $b) {
            $id = isset($b['id']) ? (string) $b['id'] : '';
            $html .= sprintf(
                '<option value="%s" %s>%s</option>',
                esc_attr($id),
                selected($selected, $id, false),
                esc_html((string) ($b['name'] ?? $id))
            );
        }
        return $html . '</select>';
    }

    private static function warehouse_select(
        array $branches,
        string $branch_id,
        string $selected,
        string $error
    ): string {
        if ($error !== '' && !$branches) {
            return '<input type="hidden" name="warehouse_id" value="' . esc_attr($selected) . '">'
                . '<em>' . esc_html__('تا وقتی اتصال برقرار نشود، فهرست انبارها نمی‌آید.', 'labelmod-connector') . '</em>';
        }

        $html = '<select name="warehouse_id"><option value="">—</option>';
        foreach ($branches as $b) {
            // فقط انبارهای شعبه انتخاب‌شده: انبار شعبه دیگر را سرور
            // رد می‌کند، پس نشان‌دادنش فقط یک تله است.
            if ($branch_id !== '' && (string) ($b['id'] ?? '') !== $branch_id) {
                continue;
            }
            $warehouses = isset($b['warehouses']) && is_array($b['warehouses']) ? $b['warehouses'] : [];
            foreach ($warehouses as $w) {
                $id = isset($w['id']) ? (string) $w['id'] : '';
                $html .= sprintf(
                    '<option value="%s" %s>%s</option>',
                    esc_attr($id),
                    selected($selected, $id, false),
                    esc_html((string) ($w['name'] ?? $id))
                );
            }
        }
        return $html . '</select>';
    }

    private static function row(string $label, string $field, string $help): void
    {
        $heading = esc_html($label);
        if (preg_match('/^<(?:select|textarea|input type="(?:text|url|password)") name="([a-z_]+)"/', $field, $match)) {
            $id = 'lmc-' . $match[1];
            $field = str_replace($match[0], $match[0] . ' id="' . esc_attr($id) . '"', $field);
            $heading = '<label for="' . esc_attr($id) . '">' . $heading . '</label>';
        }
        printf(
            '<tr><th scope="row">%s</th><td>%s<p class="description">%s</p></td></tr>',
            $heading,
            // فیلدها بالا با esc_attr ساخته شده‌اند؛ اینجا HTML عمدی است.
            $field, // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped
            esc_html($help)
        );
    }
}
