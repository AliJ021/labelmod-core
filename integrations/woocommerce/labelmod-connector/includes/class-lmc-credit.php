<?php
defined('ABSPATH') || exit;

// A request only. Never fetch or spend a balance using a checkout phone.
final class LMC_Credit extends WC_Payment_Gateway
{
    public function __construct()
    {
        $this->id = 'lmc_credit';
        $this->title = $this->method_title = 'اعتبار فروشگاه';
        $this->description = 'درخواست استفاده از اعتبار مرجوعی. تا تأیید فروشگاه و دریافت باقی مبلغ با کارت‌به‌کارت، سفارش در انتظار بررسی می‌ماند.';
        $this->method_description = $this->description;
        $this->form_fields = ['enabled' => ['type' => 'checkbox', 'title' => 'فعال کردن درخواست اعتبار فروشگاه', 'default' => 'no']];
        $this->init_settings();
        $this->enabled = $this->get_option('enabled', 'no');
        add_action('woocommerce_update_options_payment_gateways_' . $this->id, [$this, 'process_admin_options']);
    }

    public function is_available()
    {
        return parent::is_available() && lmc_setting('api_key') && lmc_setting('branch_id') && lmc_setting('warehouse_id');
    }

    public function process_payment($order_id)
    {
        $order = wc_get_order($order_id);
        if (!$order || !$order->needs_payment() || !$order->get_billing_phone()) {
            return ['result' => 'failure'];
        }
        $order->update_status('on-hold', 'درخواست اعتبار فروشگاه ثبت شد. مانده و دریافت وجه باید در حسابداری تأیید شود.');
        WC()->cart->empty_cart();
        return ['result' => 'success', 'redirect' => $this->get_return_url($order)];
    }
}

add_filter('woocommerce_payment_gateways', static function ($gateways) {
    $gateways[] = LMC_Credit::class;
    return $gateways;
});

add_filter('woocommerce_order_actions', static function ($actions, $order = null) {
    if ($order instanceof WC_Order && $order->get_payment_method() === 'lmc_credit' && $order->has_status('on-hold')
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
            return $gateway ? ['title' => $gateway->title, 'description' => $gateway->description] : [];
        }
    });
});
