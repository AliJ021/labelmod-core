<?php
/** Read-only WooCommerce catalogue report. Product mappings belong to individual variations. */
if (!defined('ABSPATH')) { exit; }

class LMC_Unlinked_Products
{
    const PAGE_SIZE = 25;

    /** Apply the same catalogue, visibility and search predicates to the count and the page. */
    public static function page(string $search, string $sku_filter, int $requested): array
    {
        global $wpdb;
        $args = [LMC_Stock_Sync::META_KEY];
        $from = "FROM {$wpdb->posts} p
            LEFT JOIN {$wpdb->posts} parent ON p.post_type='product_variation' AND parent.ID=p.post_parent
            WHERE ((p.post_type='product' AND NOT EXISTS (
                SELECT 1 FROM {$wpdb->term_relationships} rel
                JOIN {$wpdb->term_taxonomy} tax ON tax.term_taxonomy_id=rel.term_taxonomy_id
                JOIN {$wpdb->terms} term ON term.term_id=tax.term_id
                WHERE rel.object_id=p.ID AND tax.taxonomy='product_type' AND term.slug<>'simple'
            )) OR (p.post_type='product_variation' AND parent.post_type='product'))
            AND NOT EXISTS (SELECT 1 FROM {$wpdb->postmeta} link
                WHERE link.post_id=p.ID AND link.meta_key=%s AND TRIM(link.meta_value)<>'')";
        // Drafts and disabled variations are useful to the catalogue manager before publishing.
        if (current_user_can('edit_others_products') && current_user_can('read_private_products')) {
            $states = "('publish','private','draft','pending','future')";
            $from .= " AND p.post_status IN {$states} AND (parent.ID IS NULL OR parent.post_status IN {$states})";
        } else {
            $from .= " AND p.post_status='publish' AND (parent.ID IS NULL OR parent.post_status='publish')";
        }
        $sku_rows = "SELECT 1 FROM {$wpdb->postmeta} sku WHERE sku.post_id=p.ID AND sku.meta_key='_sku'";
        if ($sku_filter === 'missing' || $sku_filter === 'present') {
            $from .= $sku_filter === 'missing' ? ' AND NOT EXISTS (' : ' AND EXISTS (';
            $from .= $sku_rows . " AND TRIM(sku.meta_value)<>'')";
        }
        if ($search !== '') {
            $like = '%' . $wpdb->esc_like($search) . '%';
            $from .= " AND (p.post_title LIKE %s OR parent.post_title LIKE %s OR EXISTS ({$sku_rows} AND sku.meta_value LIKE %s))";
            array_push($args, $like, $like, $like);
        }
        $count = $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) {$from}", $args));
        if ($count === null || $wpdb->last_error !== '') { throw new RuntimeException('catalogue count failed'); }
        $pages = max(1, (int) ceil((int) $count / self::PAGE_SIZE));
        $page = min(max(1, $requested), $pages);
        $sql = "SELECT p.ID, p.post_type, p.post_status, parent.post_status AS parent_status, COALESCE(parent.ID,p.ID) AS edit_id,
            COALESCE(parent.post_title,p.post_title) AS title,
            (SELECT sku.meta_value FROM {$wpdb->postmeta} sku WHERE sku.post_id=p.ID AND sku.meta_key='_sku'
                ORDER BY sku.meta_id LIMIT 1) AS sku
            {$from} ORDER BY COALESCE(parent.ID,p.ID) DESC, p.menu_order, p.ID LIMIT %d OFFSET %d";
        $args[] = self::PAGE_SIZE;
        $args[] = ($page - 1) * self::PAGE_SIZE;
        $rows = $wpdb->get_results($wpdb->prepare($sql, $args), ARRAY_A);
        if (!is_array($rows) || $wpdb->last_error !== '') { throw new RuntimeException('catalogue list failed'); }
        return ['rows' => $rows, 'total' => (int) $count, 'page' => $page, 'pages' => $pages];
    }

    public static function render(): void
    {
        $input = static function (string $key): string {
            return isset($_GET[$key]) && is_string($_GET[$key]) ? sanitize_text_field(wp_unslash($_GET[$key])) : '';
        };
        $search = $input('lmc_search');
        $filter = $input('lmc_sku');
        $filters = ['' => 'همه', 'missing' => 'بدون SKU', 'present' => 'دارای SKU'];
        if (!isset($filters[$filter])) { $filter = ''; }
        $base = ['page' => LMC_Settings::PAGE, 'lmc_section' => 'unlinked'];
        echo '<section class="lmc-card lmc-unlinked" aria-labelledby="lmc-unlinked-title"><h2 id="lmc-unlinked-title">کالاهای متصل‌نشده</h2>';
        echo '<p class="description">هر ردیف یک کالای ساده یا یک رنگ و سایز است که هنوز شناسهٔ اتصال حسابداری برای آن در سایت ذخیره نشده است.</p>';
        echo '<p class="description">برای بررسی، روی نام کالا بزنید و SKU همان ردیف را با کد تنوع در حسابداری مقایسه کنید.</p>';
        echo '<form class="lmc-catalog-filter" action="' . esc_url(admin_url('admin.php')) . '" method="get">';
        foreach ($base as $key => $value) {
            echo '<input type="hidden" name="' . esc_attr($key) . '" value="' . esc_attr($value) . '">';
        }
        echo '<label>نام کالا یا SKU<input class="regular-text" type="search" name="lmc_search" value="' . esc_attr($search) . '"></label>';
        echo '<label>کد کالا<select name="lmc_sku">';
        foreach ($filters as $key => $name) {
            echo '<option value="' . esc_attr($key) . '"' . selected($filter, $key, false) . '>' . esc_html($name) . '</option>';
        }
        echo '</select></label><button type="submit" class="button">نمایش</button>';
        if ($search !== '' || $filter !== '') {
            echo '<a href="' . esc_url(add_query_arg($base, admin_url('admin.php'))) . '">پاک کردن فیلتر</a>';
        }
        echo '</form>';
        try {
            $result = self::page($search, $filter, (int) $input('lmc_p'));
        } catch (RuntimeException $e) {
            echo '<p role="alert">خواندن فهرست کالاها ناموفق بود. صفحه را دوباره باز کنید.</p></section>';
            return;
        }
        if (!$result['total']) {
            echo '<p>' . ($search !== '' || $filter !== '' ? 'کالای متصل‌نشده‌ای با این فیلتر پیدا نشد.' : 'تمام کالاها و تنوع‌های قابل مشاهده شناسهٔ اتصال دارند.') . '</p></section>';
            return;
        }
        $start = ($result['page'] - 1) * self::PAGE_SIZE + 1;
        $end = $start + count($result['rows']) - 1;
        echo '<p>' . esc_html(sprintf('ردیف %s تا %s از %s', number_format_i18n($start), number_format_i18n($end), number_format_i18n($result['total']))) . '</p>';
        echo '<table class="widefat striped"><thead><tr><th scope="col">کالا و تنوع</th><th scope="col">SKU همین ردیف</th></tr></thead><tbody>';
        foreach ($result['rows'] as $row) {
            $sku = trim((string) $row['sku']);
            $name = $row['title'] !== '' ? $row['title'] : 'بدون عنوان';
            $url = get_edit_post_link((int) $row['edit_id'], 'raw');
            $detail = 'کالای ساده';
            if ($row['post_type'] === 'product_variation') {
                $variation = wc_get_product((int) $row['ID']);
                $attrs = $variation ? wp_strip_all_tags(wc_get_formatted_variation($variation, true, true, false)) : '';
                $detail = 'تنوع #' . $row['ID'] . ($attrs === '' ? '' : ' · ' . html_entity_decode($attrs, ENT_QUOTES, 'UTF-8'));
            }
            if ($row['post_status'] !== 'publish' || ($row['parent_status'] && $row['parent_status'] !== 'publish')) {
                $detail .= ' · منتشرنشده';
            }
            echo '<tr><th scope="row">' . ($url ? '<a href="' . esc_url($url) . '">' . esc_html($name) . '</a>' : esc_html($name))
                . '<small>' . esc_html($detail) . '</small></th><td>' . ($sku === '' ? 'بدون SKU' : '<bdi>' . esc_html($sku) . '</bdi>') . '</td></tr>';
        }
        echo '</tbody></table>';
        if ($result['pages'] > 1) {
            echo '<nav class="lmc-catalog-pages" aria-label="صفحه‌های کالاهای متصل‌نشده">';
            foreach ([-1 => 'صفحهٔ قبل', 1 => 'صفحهٔ بعد'] as $step => $name) {
                $page = $result['page'] + $step;
                if ($page < 1 || $page > $result['pages']) { continue; }
                $url = add_query_arg($base + ['lmc_search' => $search, 'lmc_sku' => $filter, 'lmc_p' => $page], admin_url('admin.php'));
                echo '<a class="button" href="' . esc_url($url) . '">' . esc_html($name) . '</a>';
            }
            echo '</nav>';
        }
        echo '</section>';
    }
}
