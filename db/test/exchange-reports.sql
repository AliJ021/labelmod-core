-- Reconstruct the financial snapshots of receipt 1548 in a rolled-back fixture.
-- Amounts are rials. The API suite separately exercises register posting and retries.
BEGIN;
DO $test$
DECLARE
  br uuid := '00000000-0000-7000-8000-000000000001';
  wh uuid := '00000000-0000-7000-8000-000000000101';
  actor uuid := '00000000-0000-7000-8000-0000000000f1';
  d date := '2026-11-30';
  start_at timestamptz := platform.business_day_start(d);
  original uuid := gen_random_uuid();
  replacement uuid := gen_random_uuid();
  buyer uuid := gen_random_uuid();
  product uuid;
  old_sku uuid;
  new_sku uuid;
  old_line uuid;
  prior uuid;
  ret uuid;
  next_value numeric;
  old_value numeric := 89000000;
  event_time timestamptz;
  report record;
BEGIN
  INSERT INTO sales.customer(id,full_name) VALUES (buyer,'1548 fixture');
  INSERT INTO sales.invoice(id,branch_id,warehouse_id,channel,status,occurred_at,gross_amount,net_amount,cogs_amount)
  VALUES (original,br,wh,'web','draft',start_at - interval '2 hours 13 minutes',128800000,128800000,70000000),
         (replacement,br,wh,'pos','draft',start_at + interval '6 hours 3 minutes',89000000,89000000,31000000),
         (gen_random_uuid(),br,wh,'web','finalized',start_at + interval '15 hours 48 minutes',59500000,59500000,25000000);
  UPDATE sales.invoice SET customer_id=buyer WHERE id IN (original,replacement);
  INSERT INTO catalog.product(code,name_internal) VALUES ('TEST1548','Exchange fixture') RETURNING id INTO product;
  INSERT INTO catalog.variation(product_id,color,size,sku) VALUES (product,'A','32','TEST1548-A') RETURNING id INTO old_sku;
  INSERT INTO catalog.variation(product_id,color,size,sku) VALUES (product,'B','33','TEST1548-B') RETURNING id INTO new_sku;
  INSERT INTO sales.invoice_line(invoice_id,line_no,variation_id,qty,unit_price,discount_amount,discount_reason,net_amount,cogs_amount)
  VALUES (original,1,old_sku,1,75600000,10000000,'test',65600000,30000000) RETURNING id INTO old_line;
  INSERT INTO sales.invoice_line(invoice_id,line_no,variation_id,qty,unit_price,discount_amount,discount_reason,net_amount,cogs_amount)
  VALUES (replacement,1,new_sku,1,91000000,2000000,'test',89000000,31000000);
  UPDATE sales.invoice SET gross_amount=gross_amount+10000000,discount_amount=10000000 WHERE id=original;
  UPDATE sales.invoice SET gross_amount=gross_amount+2000000,discount_amount=2000000 WHERE id=replacement;
  UPDATE sales.invoice SET status='partially_returned' WHERE id IN (original,replacement);
  INSERT INTO sales.invoice_number(invoice_id,number) VALUES (original,'1548');
  INSERT INTO sales.sale_return(branch_id,warehouse_id,invoice_id,kind,status,reason_code,occurred_at,net_amount,cogs_amount)
  VALUES (br,wh,original,'exchange','posted','size_small',start_at + interval '6 hours 3 minutes',65600000,30000000)
  RETURNING id INTO ret;
  INSERT INTO sales.exchange(receipt_root_id,original_invoice_id,replacement_invoice_id,return_id,actor_id,policy,
                             returned_value,replacement_value,debt_applied,transfer_amount,funded_transfer,collect_amount,refund_amount)
  VALUES (original,original,replacement,ret,actor,'debt_first',65600000,89000000,0,65600000,65600000,23400000,0);
  INSERT INTO sales.sale_return_line(return_id,invoice_line_id,qty,unit_price,net_amount,unit_cost,cogs_amount)
  VALUES (ret,old_line,1,75600000,65600000,30000000,30000000);
  SELECT * INTO STRICT report FROM sales.report_profit_by_product(d-1,d-1,br) WHERE variation_id=old_sku;
  IF (report.qty_returned,report.net_amount) IS DISTINCT FROM (0,65600000) THEN
    RAISE EXCEPTION 'A later exchange changed the original day: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.report_profit_by_product(d,d,br) WHERE variation_id=old_sku;
  IF (report.qty_sold,report.qty_returned,report.net_amount,report.cogs_amount) IS DISTINCT FROM (0,1,-65600000,-30000000) THEN
    RAISE EXCEPTION 'Old SKU on exchange day: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.report_profit_by_product(d,d,br) WHERE variation_id=new_sku;
  IF (report.qty_sold,report.qty_returned,report.net_amount,report.cogs_amount) IS DISTINCT FROM (1,0,89000000,31000000) THEN
    RAISE EXCEPTION 'New SKU on exchange day: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.report_events(d,d,br) WHERE kind='exchange';
  IF (report.gross,report.discount,report.net) IS DISTINCT FROM (15400000,-8000000,23400000) THEN
    RAISE EXCEPTION 'Discounted exchange must report the difference of both discounts: %',report; END IF;
  IF sales.invoice_display_number(replacement) IS DISTINCT FROM '1548' THEN
    RAISE EXCEPTION 'Replacement lost the original receipt number'; END IF;

  SELECT * INTO STRICT report FROM sales.dashboard_period(br,d,d) WHERE channel='web';
  IF (report.invoice_count,report.return_count,report.gross_amount,report.average_invoice,report.sales_amount,report.profit_amount)
      IS DISTINCT FROM (1,0,59500000,59500000,82900000,56900000) THEN
    RAISE EXCEPTION 'Period totals or average include the replacement as a new sale: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.report_summary(d,d,br);
  IF (report.channel,report.net_amount,report.return_amount,report.invoice_count,report.return_count,report.profit_amount)
      IS DISTINCT FROM ('web',82900000,0,1,0,56900000) THEN RAISE EXCEPTION 'Daily channels: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.report_compare(d,d,d-1,d-1,br);
  IF (report.channel,report.net_amount,report.invoice_count,report.prev_net_amount,report.prev_invoice_count,report.delta_amount)
      IS DISTINCT FROM ('web',82900000,1,128800000,1,-45900000) THEN RAISE EXCEPTION 'Comparison: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.report_hourly(d,d,br) WHERE hour_of_day=6;
  IF (report.channel,report.net_amount,report.invoice_count) IS DISTINCT FROM ('web',23400000,0) THEN
    RAISE EXCEPTION 'Exchange hour: %',report; END IF;
  IF (SELECT sum(net_amount) FROM sales.report_hourly(d,d,br)) IS DISTINCT FROM 82900000::numeric THEN
    RAISE EXCEPTION 'The sum of hours differs from the day'; END IF;

  SELECT * INTO STRICT report FROM sales.daily_summary(br,d);
  IF (report.sales_amount,report.invoice_count,report.return_count) IS DISTINCT FROM (82900000,1,0) THEN
    RAISE EXCEPTION 'Dashboard day: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.daily_summary_hourly(br,d) WHERE hour_of_day=6;
  IF (report.sales_amount,report.invoice_count,report.return_count) IS DISTINCT FROM (23400000,0,0) THEN
    RAISE EXCEPTION 'Dashboard hour: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.daily_summary_range(br,d,d);
  IF (report.sales_amount,report.invoice_count,report.return_count) IS DISTINCT FROM (82900000,1,0) THEN
    RAISE EXCEPTION 'Trend: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.report_basket(d,d,br);
  IF (report.channel,report.net_amount,report.invoice_count,report.known_customers,report.anonymous_count)
      IS DISTINCT FROM ('web',82900000,1,0,1) THEN RAISE EXCEPTION 'Basket: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.report_customer_basket(d,d,br) WHERE customer_id=buyer;
  IF (report.net_amount,report.invoice_count,report.last_purchase)
      IS DISTINCT FROM (23400000,0,d-1) THEN RAISE EXCEPTION 'Customer basket: %',report; END IF;

  -- Exchange the replacement again on two later days: equal price, then a refund.
  prior := replacement;
  FOREACH next_value IN ARRAY ARRAY[89000000,70000000] LOOP
    d := d+1;
    event_time := platform.business_day_start(d) + interval '10 hours';
    INSERT INTO sales.invoice(branch_id,warehouse_id,channel,status,occurred_at,gross_amount,net_amount)
    VALUES (br,wh,'pos','finalized',event_time,next_value,next_value) RETURNING id INTO replacement;
    INSERT INTO sales.sale_return(branch_id,warehouse_id,invoice_id,kind,status,reason_code,occurred_at,net_amount)
    VALUES (br,wh,prior,'exchange','posted','size_small',event_time,old_value) RETURNING id INTO ret;
    INSERT INTO sales.exchange(receipt_root_id,original_invoice_id,replacement_invoice_id,return_id,actor_id,policy,
                               returned_value,replacement_value,debt_applied,transfer_amount,funded_transfer,collect_amount,refund_amount)
    VALUES (NULL,prior,replacement,ret,actor,'debt_first',old_value,next_value,0,next_value,next_value,0,old_value-next_value);
    SELECT * INTO STRICT report FROM sales.dashboard_period(br,d,d) WHERE channel='web';
    IF (report.sales_amount,report.invoice_count,report.return_count,report.average_invoice)
        IS DISTINCT FROM (next_value-old_value,0,0,NULL::numeric) THEN RAISE EXCEPTION 'Repeated exchange: %',report; END IF;
    SELECT * INTO STRICT report FROM sales.report_hourly(d,d,br);
    IF (report.net_amount,report.channel,report.invoice_count) IS DISTINCT FROM (next_value-old_value,'web',0)
       THEN RAISE EXCEPTION 'Repeated exchange hour: %',report; END IF;
    prior := replacement;
    old_value := next_value;
  END LOOP;
  -- Legacy replacements did not store the shared receipt id. Reports must
  -- still trace a second replacement back to the original web sale.
  SELECT * INTO STRICT report FROM sales.dashboard_channel_activity(br,d);
  IF (report.channel,report.sales_amount,report.exchange_count,report.invoice_count)
      IS DISTINCT FROM ('web',-19000000,1,0) THEN RAISE EXCEPTION 'Legacy chain: %',report; END IF;
  -- An ordinary return of the final replacement stays on the original channel.
  d := d+1;
  INSERT INTO sales.sale_return(branch_id,warehouse_id,invoice_id,kind,status,reason_code,occurred_at,net_amount)
  VALUES (br,wh,prior,'return','posted','size_small',platform.business_day_start(d),old_value);
  SELECT * INTO STRICT report FROM sales.report_summary(d,d,br);
  IF (report.channel,report.invoice_count,report.return_count,report.net_amount-report.return_amount)
      IS DISTINCT FROM ('web',0,1,-old_value) THEN RAISE EXCEPTION 'Return after exchange: %',report; END IF;
  SELECT * INTO STRICT report FROM sales.report_hourly(d,d,br);
  IF report.net_amount IS DISTINCT FROM -old_value THEN RAISE EXCEPTION 'Ordinary refund hour: %',report; END IF;
END
$test$;
ROLLBACK;
