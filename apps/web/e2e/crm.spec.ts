import { test,expect,openZone } from "./fixtures";
test("CRM displays all channels and submits a single rated call in place",async({page,api})=>{
  const rows=["pos","instagram","web"].map((channel,i)=>({channel,id:"i"+i,customer:"مشتری آزمایشی "+i,
    number:"154"+i,reachable:true,sold:"2026-12-14T10:15:00Z",seller:"فروشنده نمونه",due:"2026-12-17",closed:false}));
  let calls=0;
  api.handlers.set("POST /crm",async route=>{
    const b=route.request().postDataJSON();
    if(b.action==="call"){
      expect(b).toMatchObject({invoiceId:"i0",version:0,outcome:"done",score:5,next:null,note:"رفتار خوب بود"});
      calls++;
    }
    const replies:Record<string,unknown>={
      branches:{places:[{id:"b1",name:"شعبه اصلی",manage:true}]},
      list:{rows:rows.slice(calls),today:"2026-12-17",policy:{delay:3,agent:null},agents:[],assigned:true,more:false},
      detail:{rate:true,mobile:"09120000000",total:"15000000",history:[],products:[{sku:"SKU-M",name:"کت بلند زمستانی",color:"مشکی",size:"XL",qty:"1",returned:"0",amount:"15000000"}]},
      call:{ok:true},month:{start:"2026-11-22",scores:[{name:"فروشنده نمونه",responses:1,average:"5.00",points:5,low:0}]}
    };
    await route.fulfill({json:replies[b.action]});
  });
  await page.goto("/");
  await openZone(page,"پیگیری مشتریان · CRM");
  const area=page.locator(".crm");
  await expect(area.locator(".crm-row")).toHaveCount(3);
  await area.locator(".crm-row").first().click();
  await expect(area.getByRole("link")).toHaveAttribute("href","tel:09120000000");
  await expect(area.getByText("کت بلند زمستانی",{exact:false})).toBeVisible();
  if(page.viewportSize()!.width>=1024){
    expect((await area.getByLabel("نتیجهٔ تماس").boundingBox())!.width).toBeLessThanOrEqual(400);
    expect((await area.getByRole("button",{name:"ثبت نتیجهٔ تماس"}).boundingBox())!.width).toBeLessThanOrEqual(240);
  }
  await area.getByLabel("نتیجهٔ تماس").selectOption("retry");
  await expect(area.getByRole("textbox", { name: "تاریخ پیگیری بعدی" })).toBeVisible();
  await expect(area.getByRole("button",{name:"ثبت نتیجهٔ تماس"})).toBeDisabled();
  await area.getByLabel("نتیجهٔ تماس").selectOption("done");
  await area.getByRole("button",{name:"۵",exact:true}).click();
  await area.locator("textarea").fill("رفتار خوب بود");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
  if(process.env.LMC_SHOTS) {
    await page.evaluate(()=>window.scrollTo(0,0));
    await page.screenshot({path:process.env.LMC_SHOTS+"/crm"+page.viewportSize()!.width+".png"});
  }
  await area.getByRole("button",{name:"ثبت نتیجهٔ تماس"}).click();
  await expect(area.locator(".crm-row")).toHaveCount(2);
  expect(calls).toBe(1);
  await area.getByRole("button",{name:"عملکرد ماهانه"}).click();
  await expect(area.getByText("۵ امتیاز",{exact:true})).toBeVisible();
});

test("three channels for one customer share one contact and preserve separate call targets",async({page,api})=>{
  const rows=["pos","instagram","web"].map((channel,i)=>({channel,id:"i"+i,groupKey:"group1",customer:"یک مشتری",
    number:"154"+i,reachable:true,sold:"2026-12-14T10:15:00Z",seller:"همکار "+i,due:"2026-12-17",closed:false}));
  let selected="";
  api.handlers.set("POST /crm",async route=>{
    const b=route.request().postDataJSON();
    if(b.action==="detail")selected=b.invoiceId;
    const replies:Record<string,unknown>={
      branches:{places:[{id:"b1",name:"شعبه اصلی",manage:true}]},
      list:{rows,today:"2026-12-17",matches:1,invoices:3,policy:{delay:3,agent:null},agents:[],assigned:true,more:false},
      detail:{rate:true,mobile:"09120000000",total:"15000000",history:[],products:[]}
    };
    await route.fulfill({json:replies[b.action]});
  });
  await page.goto("/?page=crm");
  await expect(page.locator(".crm-row")).toHaveCount(1);
  await page.locator(".crm-row").click();
  await expect.poll(()=>selected).toBe("i0");
  await page.locator(".crm-tabs button").filter({hasText:"همکار 2"}).click();
  await expect.poll(()=>selected).toBe("i2");
  await expect(page.locator(".crm a[href^='tel:']")).toHaveCount(1);
});
