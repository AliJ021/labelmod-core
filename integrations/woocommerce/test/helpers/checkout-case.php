<?php
if (!function_exists('assert_eq')) { exit(2); }

function get_user_meta($id,$key,$single) { return $GLOBALS['verified'][$key] ?? ''; }
function add_filter(...$args) {}
function wc_add_notice(...$args) {}
function WC() { return $GLOBALS['shop']; }
class WC_Payment_Gateway {
    public $id, $title, $method_title, $description, $method_description, $form_fields, $enabled;
    public function init_settings(){}
    public function get_option($key,$default){return $key==='enabled'?'yes':'bank';}
    public function is_available(){return true;}
    public function get_return_url($order){return 'received';}
}
class WC_Order_Item_Fee {
    public $id, $amount;
    public function set_name($value){}
    public function set_tax_status($value){}
    public function set_amount($value){}
    public function set_total($value){$this->amount=$value;}
    public function add_meta_data($key,$value,$unique){$this->id=$value;}
    public function get_meta($key){return $this->id;}
    public function get_total(){return $this->amount;}
    public function get_total_tax(){return 0;}
}
class CheckoutOrder extends WC_Order {
    public function get_customer_id(){return 42;}
    public function get_date_paid(){return null;}
    public function is_paid(){return $this->status==='processing';}
    public function needs_payment(){return $this->status==='pending';}
    public function add_item($fee){$this->fees[]=$fee;}
    public function remove_item($id){unset($this->fees[$id]);}
    public function set_total($amount){$this->total=(string) $amount;}
    public function set_payment_method($bank){$this->method=$bank->id;}
    public function update_status($status,$note){$this->status=$status;}
}
$shop=new class {
    public $cart;
    public function __construct(){$this->cart=$this;}
    public function get_total($context){return '100000';}
    public function empty_cart(){}
    public function payment_gateways(){return new class {
        public function payment_gateways(){return ['bank'=>new class {
            public $id='bank',$has_fields=false;
            public function is_available(){return true;}
            public function process_payment($id){return ['result'=>'success','redirect'=>'bank'];}
        }];}
    };}
};
require_once __DIR__.'/../../labelmod-connector/includes/class-lmc-credit.php';
$credit_requests=[];
$verified=['_lmsa_mobile'=>'09120000000','billing_phone'=>'09120000000'];
$available='1500000';
$checkout=new LMC_Credit();
assert_eq('unverified billing phone cannot access store credit',$checkout->is_available(),false);
assert_eq('no account lookup without OTP proof',count($credit_requests),0);
$verified['_lmsa_mobile_verified']='2026-10-12 00:01:02';
assert_eq('verified mobile can use store credit',$checkout->is_available(),true);
function credit_fixture($id){
    $order=new CheckoutOrder();
    $order->id=$id;
    $order->items=[1=>new WC_Order_Item_Product('CREDIT-SKU',1,'100000')];
    $order->total='100000';
    $order->method='lmc_credit';
    $order->phone='09120000000';
    $order->status='pending';
    $GLOBALS['lmc_test_orders'][$id]=$order;
    return $order;
}
function is_checkout(){return $GLOBALS['is_checkout'];}
$is_checkout=false;
assert_eq('block balance never surfaced on unrelated pages',$checkout->block_data(),[]);
$is_checkout=true;
assert_eq('verified checkout balance in rials',$checkout->block_data()['balance'],'1500000');
$lost_response=true;
$full=credit_fixture(2150);
$full->phone='09121111111';
assert_eq('cannot spend another billing phone credit',$checkout->process_payment(2150)['result'],'failure');
$full->phone='09120000000';
assert_eq('complete without another OTP or staff action',$checkout->process_payment(2150)['redirect'],'received');
$reserves=array_values(array_filter($credit_requests,fn($r)=>$r['action']==='reserve'));
assert_eq('retry identical hold after lost response',count($reserves)===2 && $reserves[0]===$reserves[1],true);
assert_eq('confirmed invoice for full credit',$full->get_meta(LMC_Order_Sync::META_INVOICE),'credit-id');
assert_eq('credit is linked to the checkout hold',$full->get_meta(LMC_Order_Sync::META_PAYLOAD)['checkoutHold'],'hold-1');
assert_eq('double click does not create another hold',$checkout->process_payment(2150)['result'],'failure');
$available='250000';
$split=new LMC_Credit();
$partial=credit_fixture(2151);
assert_eq('remainder redirects straight to bank',$split->process_payment(2151)['redirect'],'bank');
assert_eq('bank sees only the remainder',$partial->total,'75000');
assert_eq('no invoice until capture',is_wp_error(LMC_Order_Sync::build_payload($partial)),true);
$partial->txn='TX123';
$partial->status='processing';
$partial->update_meta_data(LMC_Order_Sync::META_PAID,'yes');
LMC_Order_Sync::send(2151);
$sent=$partial->get_meta(LMC_Order_Sync::META_PAYLOAD);
assert_eq('mixed original total',[$sent['paymentRef'],$sent['paidAmount'],$sent['paymentMethod']],['TX123','1000000','store_credit']);
assert_eq('confirmed mixed invoice',$partial->get_meta(LMC_Order_Sync::META_INVOICE),'credit-id');
$abandoned=credit_fixture(2152);
$split->process_payment(2152);
LMC_Credit::release(2152);
assert_eq('unpaid cancellation restores total',[$abandoned->total,$abandoned->fees,$abandoned->get_meta('_lmc_checkout_hold')],['100000',[],'']);
LMC_Credit::release(2151);
assert_eq('capture blocks release',count(array_filter($credit_requests,fn($r)=>$r['action']==='cancel')),1);
