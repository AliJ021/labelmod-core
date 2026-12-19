<?php
/** Operator decisions are separate from inventory. No review row is a stock acknowledgement. */
defined('ABSPATH') || exit;

final class LMC_Stock_Review
{
    const PAGE_SIZE = 20;
    const VERSION = 'lmc_hold_review_version';
    const FEED = 'lmc_review_feed';

    private static function table(): string
    {
        global $wpdb;
        return $wpdb->prefix . 'lmc_hold_review';
    }

    public static function init(): void
    {
        add_action('admin_init', [__CLASS__, 'install']);
        add_action('admin_post_lmc_hold_review', [__CLASS__, 'handle']);
        add_action(LMC_STOCK_EVENT, [__CLASS__, 'retry_waiting'], 30);
    }

    // Additive and independent: a failed upgrade must never disable the stock ledger.
    public static function install(): void
    {
        global $wpdb;
        if (get_option(self::VERSION) || !current_user_can('manage_woocommerce')) { return; }
        if (!function_exists('dbDelta')) { require_once ABSPATH . 'wp-admin/includes/upgrade.php'; }
        $t = self::table();
        $collate = $wpdb->get_charset_collate();
        dbDelta("CREATE TABLE {$t} (
            id bigint unsigned NOT NULL AUTO_INCREMENT,
            order_id bigint unsigned NOT NULL,
            item_id bigint unsigned NOT NULL,
            product_id bigint unsigned NOT NULL,
            qty int unsigned NOT NULL,
            confirmed tinyint unsigned NOT NULL,
            created_at bigint unsigned NOT NULL,
            scope_key char(64) NOT NULL,
            decision varchar(12) NOT NULL,
            actor bigint unsigned NOT NULL,
            logged_at bigint unsigned NOT NULL,
            PRIMARY KEY  (id),
            KEY item_history (order_id,item_id,id)
        ) {$collate};");
        if ($wpdb->get_var($wpdb->prepare("SHOW TABLES LIKE %s", $wpdb->esc_like($t))) === $t) {
            update_option(self::VERSION, 1, false);
        }
    }

    public static function scope(): string
    {
        return hash('sha256', wp_json_encode([LMC_Stock_Ledger::epoch(), lmc_setting('branch_id'), lmc_setting('warehouse_id')]));
    }

    private static function read(string $sql): array
    {
        global $wpdb;
        $rows = $wpdb->get_results($sql, ARRAY_A);
        if (!is_array($rows) || $wpdb->last_error !== '') {
            throw new RuntimeException('خواندن فهرست کسرها ممکن نشد.');
        }
        return $rows;
    }

    /** The last visibility decision only applies to the same line, version and warehouse. */
    private static function source(): string
    {
        global $wpdb;
        $ledger = LMC_Stock_Ledger::table();
        $t = self::table();
        $epoch = LMC_Stock_Ledger::epoch();
        $join = '';
        $hidden = '0';
        $event = '0';
        if (get_option(self::VERSION)) {
            $join = $wpdb->prepare("LEFT JOIN {$t} r ON r.id=(
                SELECT MAX(j.id) FROM {$t} j WHERE j.order_id=h.order_id AND j.item_id=h.item_id
                AND j.decision IN ('hide','show')
            ) AND r.product_id=h.product_id AND r.qty=h.qty AND r.created_at=h.created_at
              AND r.confirmed=h.confirmed AND r.scope_key=%s", self::scope());
            $event = 'COALESCE(r.id,0)';
            $hidden = "r.decision='hide'";
        }
        $deadline = time() - LMC_Stock_Ledger::STUCK_AFTER;
        return "SELECT h.*, {$event} AS event_id, CASE
            WHEN h.release_after IS NOT NULL AND h.release_epoch={$epoch} THEN 'waiting'
            WHEN {$hidden} THEN 'hidden' ELSE 'review' END AS bucket
            FROM {$ledger} h {$join}
            WHERE h.created_at < {$deadline} AND (h.confirmed<>1 OR h.ack_rev IS NULL
                OR h.ack_epoch IS NULL OR h.ack_epoch<>{$epoch})";
    }

    /** Distinct products with unresolved deductions. Unknown on a missing table or a failed read. */
    public static function telemetry(): array
    {
        $feed = get_option(self::FEED, [])['periodic'] ?? [];
        $current = false;
        $review = null;
        try {
            $current = is_array($feed) && ($feed['scope'] ?? null) === self::scope();
            $source = self::source();
            $rows = self::read("SELECT COUNT(DISTINCT product_id) AS n FROM ({$source}) b WHERE bucket='review'");
            if (isset($rows[0]['n'])) { $review = (int) $rows[0]['n']; }
        } catch (RuntimeException $error) {
            // Diagnostics must stay usable when the review table is unavailable.
        }
        return [
            'reviewProducts' => $review,
            'lastSuccess' => $current && !empty($feed['success']) ? (int) $feed['success'] : null,
            'lastOk' => $current && isset($feed['ok']) ? (bool) $feed['ok'] : null,
        ];
    }

    public static function counts(): array
    {
        $totals = ['review' => 0, 'waiting' => 0, 'hidden' => 0];
        $source = self::source();
        foreach (self::read("SELECT bucket, COUNT(*) AS n FROM ({$source}) b GROUP BY bucket") as $row) {
            $totals[$row['bucket']] = (int) $row['n'];
        }
        return $totals;
    }

    public static function page(string $bucket, int $page): array
    {
        global $wpdb;
        $source = self::source();
        return self::read($wpdb->prepare("SELECT * FROM ({$source}) b WHERE bucket=%s
            ORDER BY created_at,order_id,item_id LIMIT %d OFFSET %d",
            $bucket, self::PAGE_SIZE, (max(1, $page) - 1) * self::PAGE_SIZE));
    }

    public static function token(array $row): string
    {
        return hash('sha256', wp_json_encode([self::scope(), array_map('strval', $row)]));
    }

    public static function matches_release(int $order, int $item, string $token): bool
    {
        global $wpdb;
        $source = self::source();
        $row = self::read($wpdb->prepare("SELECT * FROM ({$source}) b WHERE order_id=%d AND item_id=%d", $order, $item))[0] ?? null;
        return $row && $row['bucket'] !== 'hidden' && hash_equals(self::token($row), $token);
    }

    private static function log_action(array $row, string $action): void
    {
        global $wpdb;
        $t = self::table();
        $ok = $wpdb->query($wpdb->prepare("INSERT INTO {$t}
            (order_id,item_id,product_id,qty,confirmed,created_at,scope_key,decision,actor,logged_at)
            VALUES (%d,%d,%d,%d,%d,%d,%s,%s,%d,%d)",
            $row['order_id'], $row['item_id'], $row['product_id'], $row['qty'], $row['confirmed'],
            $row['created_at'], self::scope(), $action, get_current_user_id(), time()));
        if ($ok !== 1) { throw new RuntimeException('ثبت سابقه ممکن نشد.'); }
    }

    public static function history(int $page): array
    {
        global $wpdb;
        $t = self::table();
        return self::read($wpdb->prepare("SELECT * FROM {$t} ORDER BY id DESC LIMIT %d OFFSET %d",
            self::PAGE_SIZE + 1, (max(1, $page) - 1) * self::PAGE_SIZE));
    }

    /** Store only fixed, locally defined messages, never remote payloads or customer details. */
    public static function diagnostic(int $order, int $item, string $message): void
    {
        $key = 'lmc_review_' . $order . '_' . $item;
        if ($message === '') { delete_transient($key); return; }
        set_transient($key, ['scope' => self::scope(), 'at' => time(), 'message' => $message], 7 * DAY_IN_SECONDS);
    }

    public static function last_issue(array $row): ?array
    {
        $key = 'lmc_review_' . $row['order_id'] . '_';
        $last = null;
        foreach ([$row['item_id'], 0] as $id) {
            $issue = get_transient($key . $id);
            if (is_array($issue) && $issue['scope'] === self::scope() && $issue['at'] >= $row['created_at']) {
                if (!$last || $issue['at'] > $last['at']) { $last = $issue; }
            }
        }
        return $last;
    }

    public static function feed_result(array $result, bool $periodic = false): void
    {
        $last = get_option(self::FEED, []);
        $scope = self::scope();
        $good = empty($result['error']) && empty($result['invalid']) && empty($result['busy']) && empty($result['conflicts']);
        $cause = 'دریافت صفحهٔ موجودی کامل نشد. تنظیمات و ارتباط را بررسی کنید.';
        if (lmc_setting('sync_stock') !== 'yes') { $cause = 'همگام‌سازی موجودی خاموش است.'; }
        elseif (!lmc_setting('warehouse_id')) { $cause = 'انبار فروشگاه انتخاب نشده است.'; }
        elseif (!empty($result['conflicts'])) { $cause = 'اتصال برخی از کدهای کالا مغایرت دارد.'; }
        elseif (!empty($result['invalid'])) { $cause = 'بخشی از اطلاعات موجودی معتبر نبود.'; }
        elseif (!empty($result['busy'])) { $cause = 'بعضی کالاها در حال تغییر بودند. همگام‌سازی دوباره لازم است.'; }
        elseif (!empty($result['network_error'])) { $cause = 'ارتباط با حسابداری برقرار نشد. اتصال شبکه را بررسی کنید.'; }
        $poll = ($last['scope'] ?? '') === $scope ? ($last['periodic'] ?? []) : [];
        if ($periodic) {
            $poll = ['scope' => $scope, 'ok' => $good, 'success' => $good ? time() : ($poll['success'] ?? 0)];
        }
        update_option(self::FEED, ['periodic' => $poll, 'scope' => $scope, 'at' => time(), 'ok' => $good, 'cause' => $good ? '' : $cause,
            'success' => $good ? time() : (($last['scope'] ?? '') === $scope ? ($last['success'] ?? 0) : 0)], false);
    }

    private static function refresh(array $row, int $epoch, float $deadline): void
    {
        $error = LMC_Stock_Sync::refresh_hold((int) $row['product_id'], (string) lmc_setting('warehouse_id'),
            $epoch, (int) $row['release_after'], $deadline);
        self::diagnostic((int) $row['order_id'], (int) $row['item_id'], $error);
    }

    /** Only retry already approved requests. A hidden notice never enters this queue. */
    public static function retry_waiting(): void
    {
        global $wpdb;
        if (lmc_setting('sync_stock') !== 'yes') { return; }
        $lock = LMC_Push_Guard::lock_name(0, $wpdb->prefix . ':hold-retry');
        if (!LMC_Push_Guard::acquire($lock)) { return; }
        try {
            $epoch = LMC_Stock_Ledger::epoch();
            $cursor = (int) get_option('lmc_review_cursor', 0);
            $table = LMC_Stock_Ledger::table();
            $rows = self::read($wpdb->prepare("SELECT order_id,item_id,product_id,release_after FROM {$table}
                WHERE release_epoch=%d AND release_after IS NOT NULL AND item_id>%d
                ORDER BY item_id LIMIT 5", $epoch, $cursor));
            $next = 0;
            $deadline = microtime(true) + 6;
            foreach ($rows as $row) {
                if ($deadline <= microtime(true) || $epoch !== LMC_Stock_Ledger::epoch()) { break; }
                $next = (int) $row['item_id'];
                try {
                    self::refresh($row, $epoch, $deadline);
                } catch (Throwable $e) {
                    self::diagnostic((int) $row['order_id'], $next, 'تطبیق انجام نشد. در نوبت بعد دوباره بررسی می‌شود.');
                }
            }
            if (count($rows) < 5 && (!$rows || $next === (int) end($rows)['item_id'])) { $next = 0; }
            update_option('lmc_review_cursor', $next, false);
        } catch (Throwable $e) {
            lmc_log('بررسی درخواست‌های تطبیق در این نوبت ممکن نشد.');
        } finally {
            LMC_Push_Guard::release($lock);
        }
    }

    /** Reject changed lines, replayed visibility forms and stale pages after a restore. */
    public static function act(string $action, array $selected): int
    {
        global $wpdb;
        if (!in_array($action, ['hide','show','verify'], true) || !$selected || count($selected) > self::PAGE_SIZE
            || !get_option(self::VERSION)) { return 0; }
        $done = 0;
        $processed = [];
        $deadline = microtime(true) + 8;
        $lock = LMC_Push_Guard::lock_name(0, $wpdb->prefix . ':hold-review');
        if (!LMC_Push_Guard::acquire($lock)) { return 0; }
        try {
            $source = self::source();
            $epoch = LMC_Stock_Ledger::epoch();
            foreach ($selected as $key => $token) {
                if ($deadline <= microtime(true) || LMC_Stock_Ledger::epoch() !== $epoch) { break; }
                if (!is_string($token) || !preg_match('/^([1-9][0-9]{0,17})-([1-9][0-9]{0,17})$/D', (string) $key, $ids)) { continue; }
                $order = (int) $ids[1];
                $item = (int) $ids[2];
                $row = self::read($wpdb->prepare("SELECT * FROM ({$source}) b WHERE order_id=%d AND item_id=%d", $order, $item))[0] ?? null;
                if (!$row || !hash_equals(self::token($row), $token)) { continue; }
                if ($action === 'verify') {
                    if ($row['bucket'] === 'hidden') { continue; }
                    if ($row['bucket'] === 'waiting') {
                        self::log_action($row, $action);
                        self::refresh($row, $epoch, $deadline);
                    } elseif ((int) $row['confirmed'] === 1 && $row['ack_rev'] === null && $row['release_after'] === null) {
                        if (isset($processed[$order])) { continue; }
                        self::log_action($row, $action);
                        $processed[$order] = true;
                        LMC_Stock_Ledger::recover_pending_order($order, $deadline);
                    } else { continue; }
                } else {
                    if ($row['bucket'] !== ($action === 'hide' ? 'review' : 'hidden')) { continue; }
                    self::log_action($row, $action);
                }
                $done++;
            }
        } finally {
            LMC_Push_Guard::release($lock);
        }
        return $done;
    }

    public static function handle(): void
    {
        if (!current_user_can('manage_woocommerce')) { wp_die('دسترسی ندارید.'); }
        check_admin_referer('lmc_hold_review');
        $action = is_string($_POST['decision'] ?? null) ? sanitize_key(wp_unslash($_POST['decision'])) : '';
        $selection = is_array($_POST['selected'] ?? null) ? wp_unslash($_POST['selected']) : [];
        $tab = $action === 'show' ? 'hidden' : (($_POST['bucket'] ?? '') === 'waiting' ? 'waiting' : 'review');
        $page = is_scalar($_POST['pno'] ?? null) ? max(1, (int) $_POST['pno']) : 1;
        try {
            $n = self::act($action, $selection);
            $detail = $action === 'verify'
                ? sprintf('%d بررسی انجام شد. فقط موارد تأییدشده بسته می‌شوند. موارد باقی‌مانده را بررسی کنید.', $n)
                : sprintf('%d اعلان تغییر کرد. موجودی و سفارش‌ها تغییری نکردند.', $n);
            if (!$n) { $detail = 'هیچ اقدامی انجام نشد. ردیف‌ها و وضعیت فعلی را بررسی و دوباره انتخاب کنید.'; }
        } catch (Throwable $e) {
            $n = 0;
            $detail = 'عملیات کامل نشد. وضعیت و تاریخچه را بررسی کنید.';
        }
        wp_safe_redirect(add_query_arg(['lmc_msg' => $n === count($selection) && $n ? 'synced' : 'hold_pending',
            'lmc_detail' => rawurlencode($detail), 'bucket' => $tab, 'pno' => $page],
            admin_url('admin.php?page=labelmod-connector&lmc_section=holds')));
        exit;
    }
}
