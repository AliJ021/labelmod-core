<?php
/** Exercise the report queries on a disposable Woo catalogue, including render and pagination. */
declare(strict_types=1);
define('ABSPATH', __DIR__);
define('ARRAY_A', 'ARRAY_A');
class LMC_Stock_Sync { const META_KEY = '_lmc_variation_id'; }
class LMC_Settings { const PAGE = 'labelmod-connector'; }
function current_user_can($cap) { return $GLOBALS['manager']; }
function esc_attr($v) { return htmlspecialchars((string)$v, ENT_QUOTES); }
function esc_html($v) { return esc_attr($v); }
function esc_url($v) { return esc_attr($v); }
function wp_unslash($v) { return $v; }
function sanitize_text_field($v) { return trim(strip_tags($v)); }
function number_format_i18n($v) { return (string)$v; }
function selected($a, $b, $echo) { return $a === $b ? ' selected' : ''; }
function admin_url($path) { return 'https://test.invalid/wp-admin/' . $path; }
function add_query_arg($args, $url) { return $url . '?' . http_build_query($args); }
function wc_get_product($id) { return $id; }
function wc_get_formatted_variation($product, $flat, $names, $skip) { return 'رنگ: زرشکی، سایز: XL'; }
function wp_strip_all_tags($v) { return strip_tags($v); }
function get_edit_post_link($id, $context) { return admin_url('post.php?post=' . $id . '&action=edit'); }

class ReportDb {
    public $posts = 'posts', $postmeta = 'meta', $term_relationships = 'rels', $terms = 'terms', $term_taxonomy = 'tax', $last_error = '';
    public $db;
    function __construct() { $this->db = new PDO('sqlite::memory:'); $this->db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION); }
    function prepare($sql, $args) {
        return preg_replace_callback('/%[ds]/', function ($m) use (&$args) {
            $v = array_shift($args);
            return $m[0] === '%d' ? (string)(int)$v : $this->db->quote((string)$v);
        }, $sql);
    }
    function esc_like($v) { return addcslashes($v, '_%\\'); }
    function get_var($sql) { return $this->db->query($sql)->fetchColumn(); }
    function get_results($sql, $format) { return $this->db->query($sql)->fetchAll(PDO::FETCH_ASSOC); }
}
function verify($condition, $message) { if (!$condition) { throw new RuntimeException($message); } }
require_once __DIR__ . '/../labelmod-connector/includes/class-lmc-unlinked-products.php';
$wpdb = new ReportDb();
$db = $wpdb->db;
$db->exec("CREATE TABLE posts(ID integer PRIMARY KEY, post_type text, post_status text, post_parent integer, post_title text, menu_order integer DEFAULT 0);
    CREATE TABLE meta(meta_id integer PRIMARY KEY, post_id integer, meta_key text, meta_value text);
    CREATE TABLE terms(term_id integer PRIMARY KEY, slug text);
    CREATE TABLE tax(term_taxonomy_id integer PRIMARY KEY, term_id integer, taxonomy text);
    CREATE TABLE rels(object_id integer, term_taxonomy_id integer);
    INSERT INTO terms VALUES(1,'variable'),(2,'external'),(3,'simple');
    INSERT INTO tax VALUES(1,1,'product_type'),(2,2,'product_type'),(3,3,'product_type');
    INSERT INTO rels VALUES(10,1),(15,2),(16,3),(20,1),(25,1);
    INSERT INTO posts VALUES(10,'product','publish',0,'Jacket',0),
      (11,'product_variation','publish',10,'Red XL',0),(12,'product_variation','publish',10,'White XL',0),
      (13,'product_variation','private',10,'Disabled size',0),(14,'product','trash',0,'Trash',0),
      (15,'product','publish',0,'External',0),(16,'product','publish',0,'Simple',0),
      (17,'product','draft',0,'Draft',0),(18,'product','publish',0,'Legacy simple',0),
      (20,'product','trash',0,'Trashed parent',0),(21,'product_variation','publish',20,'Child',0),
      (25,'product','draft',0,'Draft parent',0),(26,'product_variation','publish',25,'Draft child',0),
      (27,'product_variation','publish',99,'Orphan',0);
    INSERT INTO meta(post_id,meta_key,meta_value) VALUES(10,'_sku','MODEL-CODE-99'),(11,'_sku','LM-RED'),
      (12,'_lmc_variation_id','accounting-white'),(16,'_lmc_variation_id',''),(18,'_lmc_variation_id','accounting-simple');");
$manager = true;
$report = LMC_Unlinked_Products::page('', '', 1);
verify(array_map('intval', array_column($report['rows'],'ID')) === [26,17,16,11,13], 'leaf products, historical blank metadata and non-public rows');
verify((int)LMC_Unlinked_Products::page('LM-RED','present',1)['rows'][0]['ID'] === 11, 'variation SKU search');
verify(LMC_Unlinked_Products::page('MODEL-CODE-99','',1)['total'] === 0, 'parent SKU is not inherited by its children');
verify(LMC_Unlinked_Products::page('Jacket','missing',1)['total'] === 1, 'filter sibling missing own SKU');
$manager = false;
verify(LMC_Unlinked_Products::page('','',1)['total'] === 2, 'restricted manager sees only published products with published parents');
$_GET = ['lmc_search'=>'LM-RED'];
ob_start(); LMC_Unlinked_Products::render(); $html = ob_get_clean();
verify(strpos($html, 'post=10&amp;action=edit') !== false && strpos($html, 'تنوع #11') !== false && strpos($html, 'زرشکی') !== false, 'parent editor, attributes and variation ID');
$_GET = ['lmc_search'=>'not-found'];
ob_start(); LMC_Unlinked_Products::render(); $empty = ob_get_clean();
verify(strpos($empty, 'با این فیلتر پیدا نشد') !== false, 'filtered empty state');
for ($id=100; $id<130; $id++) { $db->exec("INSERT INTO posts VALUES($id,'product','publish',0,'Extra',0)"); }
$a = LMC_Unlinked_Products::page('Extra','',1);
$b = LMC_Unlinked_Products::page('Extra','',999);
verify($a['total'] === 30 && count($a['rows']) === 25 && $b['page'] === 2 && count($b['rows']) === 5, 'pagination and filtered count');
verify(!array_intersect(array_column($a['rows'],'ID'), array_column($b['rows'],'ID')), 'stable pages have no repeated items');
echo "Unlinked product catalogue report passed.\n";
