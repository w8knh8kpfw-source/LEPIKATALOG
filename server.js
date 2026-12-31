
const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const RENDER_EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL;
const CHAT_IDS = [
  process.env.CHAT_ID_1,
  process.env.CHAT_ID_2
].filter(Boolean).map(String);

const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
try { console.info("Supabase project host:", SUPABASE_URL ? new URL(SUPABASE_URL).host : "NOT_CONFIGURED"); } catch { console.warn("Supabase URL is invalid"); }
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || "review-photos";
const PRODUCTS=[["chicken","Куриные котлеты с овощами"],["classic","Сырники классические"],["choco","Сырники шоколадные"],["rafaello","Сырники «Рафаэлло»"],["varenko","Сырники с варёнкой"],["beef","Говяжьи котлеты"],["meatp","Блинчики с мясом"],["curdp","Блинчики с творогом"],["condensed","Блинчики с варёной сгущёнкой"],["apple","Блинчики с яблоком и корицей"],["chopped","Рубленые куриные котлеты"],["meatballs","Фрикадельки"]].map(([id,name])=>({id,name}));
const PRODUCT_STATUSES={available:"В наличии",preorder:"Готовим по предзаказу",unavailable:"Нет в наличии"};
const ORDER_STATUSES={new:"Получен",accepted:"Принят",preparing:"Готовится",ready:"Готов",courier:"Передан курьеру",completed:"Завершён",cancelled:"Отменён"};
const FULFILLMENT_TYPES={delivery:"Доставка",pickup:"Самовывоз"};

const PRODUCT_CATALOG={
  chicken:{name:"Куриные котлеты с овощами",unitPrice:7,min:10},
  classic:{name:"Сырники классические",unitPrice:6,min:10},
  choco:{name:"Сырники шоколадные",unitPrice:7,min:10},
  rafaello:{name:"Сырники «Рафаэлло»",unitPrice:7,min:10},
  varenko:{name:"Сырники с варёнкой",unitPrice:7,min:10},
  beef:{name:"Говяжьи котлеты",unitPrice:10,min:10},
  meatp:{name:"Блинчики с мясом",unitPrice:9,min:10},
  curdp:{name:"Блинчики с творогом",unitPrice:6,min:10},
  condensed:{name:"Блинчики с варёной сгущёнкой",unitPrice:6,min:10},
  apple:{name:"Блинчики с яблоком и корицей",unitPrice:7,min:10},
  chopped:{name:"Рубленые куриные котлеты",unitPrice:7.5,min:8},
  meatballs:{name:"Фрикадельки",unitPrice:25,min:1}
};
const RATE_LIMITS=new Map();
const ORDER_REQUESTS=new Map();
const PRODUCT_EDIT_SESSIONS=new Map();
const RATE_WINDOW_MS=10*60*1000;
const ORDER_REQUEST_TTL=15*60*1000;

function clientKey(req){
  const forwarded=String(req.headers["x-forwarded-for"]||"").split(",")[0].trim();
  return (forwarded||req.socket.remoteAddress||"unknown").slice(0,100);
}
function rateLimit(req,key,limit,windowMs){
  const now=Date.now(),bucket=key+":"+clientKey(req);
  let entry=RATE_LIMITS.get(bucket);
  if(!entry||now-entry.startedAt>=windowMs)entry={startedAt:now,count:0};
  entry.count++;
  RATE_LIMITS.set(bucket,entry);
  if(RATE_LIMITS.size>5000){
    for(const [k,v] of RATE_LIMITS)if(now-v.startedAt>windowMs)RATE_LIMITS.delete(k);
  }
  return {allowed:entry.count<=limit,retryAfter:Math.max(1,Math.ceil((windowMs-(now-entry.startedAt))/1000))};
}
function sendJson(res,status,payload,extraHeaders={}){
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",...extraHeaders});
  res.end(JSON.stringify(payload));
}
function hasUnsafeControl(value){
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value);
}
function priceForProduct(id,quantity,catalog=PRODUCT_CATALOG){
  const product=catalog[id];if(!product)return NaN;
  const size=Number(product.bundleSize||product.min||1);
  return Math.floor(quantity/size)*Number(product.price||0)+(quantity%size)*Number(product.unitPrice||0);
}
function formatSomoni(value){
  return (Number.isInteger(value)?String(value):value.toFixed(2).replace(/0+$/,"").replace(/\.$/,""))+" сомони";
}
function validateOrderPayload(order,catalog=PRODUCT_CATALOG){
  if(!order||typeof order!=="object"||Array.isArray(order))return {error:"Invalid order"};
  const name=typeof order.name==="string"?order.name.trim():"";
  const phone=typeof order.phone==="string"?order.phone.trim():"";
  const address=typeof order.address==="string"?order.address.trim():"";
  const comment=typeof order.comment==="string"?order.comment.trim():"";
  const digits=phone.replace(/\D/g,"");
  if(name.length<2||name.length>80||hasUnsafeControl(name))return {error:"Проверьте имя: от 2 до 80 символов."};
  if(digits.length<7||digits.length>15||hasUnsafeControl(phone))return {error:"Проверьте номер телефона."};
  if(address.length<5||address.length>250||hasUnsafeControl(address))return {error:"Проверьте адрес доставки."};
  if(comment.length>500||hasUnsafeControl(comment))return {error:"Комментарий слишком длинный или содержит недопустимые символы."};
  if(!Array.isArray(order.items)||order.items.length<1||order.items.length>12)return {error:"Некорректный состав заказа."};
  const seen=new Set(),items=[];
  for(const row of order.items){
    if(!row||typeof row!=="object"||Array.isArray(row))return {error:"В заказе обнаружен неизвестный товар."};
    // Support previously cached storefront pages, but never trust their name or price.
    const productId=typeof row.id==="string"?row.id:Object.keys(catalog).find(id=>catalog[id].name===row.name);
    if(typeof productId!=="string"||!Object.hasOwn(catalog,productId))return {error:"В заказе обнаружен неизвестный товар."};
    const product=catalog[productId],quantity=row.quantity;
    if(!Number.isSafeInteger(quantity)||quantity<product.min||quantity>200||seen.has(productId))return {error:"Некорректное количество товара: "+product.name};
    seen.add(productId);
    const total=priceForProduct(productId,quantity,catalog);
    if(!Number.isFinite(total)||total<=0)return {error:"Некорректная стоимость товара."};
    items.push({id:productId,name:product.name,quantity,total});
  }
  const total=items.reduce((sum,item)=>sum+item.total,0);
  if(!Number.isFinite(total)||total<=0||total>100000)return {error:"Сумма заказа выходит за допустимые пределы."};
  const userId=typeof order.userId==="string"&&/^[0-9a-f-]{36}$/i.test(order.userId)?order.userId:null;
  return {value:{name,phone,address,comment,items,total,userId}};
}
async function processOrderPayload(order,record,catalog){
  const checked=validateOrderPayload(order,catalog);
  if(checked.error)return {status:400,body:{error:checked.error}};
  const clean=checked.value;
  let statuses;
  try{statuses=await getProductStatuses()}
  catch(error){console.error("Could not validate product availability:",error.message);return {status:503,body:{error:"Не удалось проверить наличие товаров. Попробуйте позже."}}}
  const unavailable=clean.items.find(item=>(statuses[item.id]||"available")==="unavailable");
  if(unavailable)return {status:409,body:{error:"Товар «"+unavailable.name+"» сейчас недоступен. Обновите корзину."}};
  if(!record.trackingAttempted){
    record.trackingAttempted=true;
    try{record.trackedOrder=await createTrackedOrder({name:clean.name,phone:clean.phone,address:clean.address,comment:clean.comment,userId:clean.userId,items:clean.items.map(x=>({id:x.id,name:x.name,quantity:x.quantity,price:formatSomoni(x.total)})),total:formatSomoni(clean.total)})}
    catch(error){console.warn("Order tracking is unavailable; continuing with Telegram delivery:",error.message)}
  }
  const itemText=clean.items.map(item=>item.name+" × "+item.quantity+" — "+formatSomoni(item.total)).join("\n");
  const message=[
    "🛍 НОВЫЙ ЗАКАЗ LEPÍ","",
    "👤 Имя: "+clean.name,
    "📞 Телефон: "+clean.phone,
    "📍 Адрес: "+clean.address,
    "","🧺 Заказ:",itemText,"",
    "💰 Сумма: "+formatSomoni(clean.total),
    "💬 Комментарий: "+(clean.comment||"Нет"),
    ...(record.trackedOrder?["📦 Номер заказа: "+record.trackedOrder.order_number,"🔗 Отслеживание: "+record.trackedOrder.url,"","📦 Текущий статус: "+ORDER_STATUSES.new]:[])
  ].join("\n");
  const results=await Promise.all(CHAT_IDS.map(async chatId=>{
    if(record.sentRecipients.has(chatId))return true;
    try{
      await telegram("sendMessage",{chat_id:chatId,text:message,...(record.trackedOrder?{reply_markup:orderFulfillmentKeyboard(record.trackedOrder.id)}:{})});
      record.sentRecipients.add(chatId);
      return true;
    }catch(error){console.error("Order delivery failed:",error.message);return false}
  }));
  if(!results.every(Boolean))return {status:502,body:{error:"Не удалось доставить заказ всем получателям. Повторите отправку через минуту."}};
  return {status:200,body:{success:true,tracking:record.trackedOrder?{orderNumber:record.trackedOrder.order_number,url:record.trackedOrder.url}:null}};
}

let polling = false;
let offset = 0;

function isAdmin(chatId, userId) {
  return CHAT_IDS.includes(String(chatId)) &&
    CHAT_IDS.includes(String(userId));
}

async function telegram(method, data = {}) {
  if (!BOT_TOKEN) throw new Error("BOT_TOKEN is missing");

  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(35000)
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error(result.description || `Telegram HTTP ${response.status}`);
  }

  return result.result;
}

async function sendText(chatId, text, extra = {}) {
  return telegram("sendMessage", {
    chat_id: chatId,
    text,
    ...extra
  });
}

function supabaseHeaders(extra = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw new Error("Supabase environment variables are missing");
  }

  // Supabase secret API keys (sb_secret_) are sent only as apikey.
  // Legacy JWT service_role keys must also be sent as Bearer auth so
  // PostgREST executes requests with the service_role instead of anon.
  const headers = {
    apikey: SUPABASE_KEY,
    ...extra
  };
  if (SUPABASE_KEY.startsWith("eyJ")) {
    headers.Authorization = `Bearer ${SUPABASE_KEY}`;
  }
  return headers;
}

async function dbRequest(path, options = {}) {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/${path}`,
    {
      ...options,
      headers: supabaseHeaders(options.headers || {}),
      signal: AbortSignal.timeout(15000)
    }
  );

  const body = await response.text();

  if (!response.ok) {
    throw new Error(
      `Supabase database error ${response.status}: ${body}`
    );
  }

  return body ? JSON.parse(body) : null;
}

async function getProductStatuses(){
  const rows=await dbRequest("product_statuses?select=product_id,status");
  if(!Array.isArray(rows))throw new Error("Product statuses response is invalid");
  const statuses=Object.fromEntries(rows.map(row=>[row.product_id,row.status]));
  const missing=PRODUCTS.filter(product=>!Object.hasOwn(statuses,product.id));
  if(missing.length)throw new Error("Product statuses are missing for: "+missing.map(product=>product.id).join(", "));
  return statuses;
}
async function getProductCatalog(){
  const rows=await dbRequest("product_catalog?select=*&order=id.asc");
  if(!Array.isArray(rows)||!rows.length)throw new Error("Product catalog is empty or invalid");
  const catalog=Object.fromEntries(rows.map(row=>[row.id,{
    id:row.id,name:row.name,category:row.category,desc:row.description,badge:row.badge,
    price:Number(row.price),unitPrice:Number(row.unit_price),unit:row.unit,min:Number(row.min_quantity),
    bundleSize:Number(row.bundle_size),mode:row.mode,image:row.image_url,pos:row.image_position,
    ingredients:Array.isArray(row.ingredients)?row.ingredients:[]
  }]));
  for(const item of PRODUCTS){if(!catalog[item.id])throw new Error("Product missing: "+item.id);item.name=catalog[item.id].name;}
  return catalog;
}
async function updateProductCatalog(productId,fields){
  if(!PRODUCTS.some(item=>item.id===productId))throw new Error("Unknown product");
  const rows=await dbRequest("product_catalog?id=eq."+encodeURIComponent(productId)+"&select=id,name",{
    method:"PATCH",headers:{"Content-Type":"application/json",Prefer:"return=representation"},
    body:JSON.stringify({...fields,updated_at:new Date().toISOString()})
  });
  if(!Array.isArray(rows)||!rows[0])throw new Error("Product update returned no row");
  return rows[0];
}
async function setProductStatus(productId,status){if(!PRODUCTS.some(p=>p.id===productId)||!Object.hasOwn(PRODUCT_STATUSES,status))throw new Error("Invalid product status");return dbRequest("product_statuses?on_conflict=product_id",{method:"POST",headers:{"Content-Type":"application/json",Prefer:"resolution=merge-duplicates,return=representation"},body:JSON.stringify({product_id:productId,status,updated_at:new Date().toISOString()})})}
function productStatusKeyboard(productId,statuses){
  const current=statuses[productId]||"available";
  return {inline_keyboard:[[
    {text:(current==="available"?"✓ ":"")+"В наличии",callback_data:`stock:${productId}:available`},
    {text:(current==="preorder"?"✓ ":"")+"Предзаказ",callback_data:`stock:${productId}:preorder`},
    {text:(current==="unavailable"?"✓ ":"")+"Нет",callback_data:`stock:${productId}:unavailable`}
  ]]};
}
function productStatusText(productId,statuses){
  const product=PRODUCTS.find(p=>p.id===productId);
  if(!product) throw new Error("Unknown product");
  const status=statuses[productId]||"available";
  return `📦 ${product.name}\nСтатус: ${PRODUCT_STATUSES[status]}`;
}
function productSelectKeyboard(catalog){
  return {inline_keyboard:Object.values(catalog).map(p=>[{text:p.name.slice(0,48),callback_data:"pselect:"+p.id}])};
}
function productEditKeyboard(id){
  const fields=[["photo","Фото"],["name","Название"],["description","Описание"],["category","Категория"],["badge","Метка"],["price","Цена партии"],["unit_price","Цена за шт."],["unit","Единица"],["min","Минимум"],["ingredients","Состав"],["image_position","Положение фото"]];
  const rows=[];
  for(let i=0;i<fields.length;i+=2)rows.push(fields.slice(i,i+2).map(([key,label])=>({text:label,callback_data:"pedit:"+id+":"+key})));
  rows.push([{text:"← К списку товаров",callback_data:"plist"}]);
  return {inline_keyboard:rows};
}
async function showProductEditor(chatId,id){
  const p=(await getProductCatalog())[id];if(!p)throw new Error("Product not found");
  const body=["✏️ Редактирование товара",p.name,"","Категория: "+p.category,"Описание: "+(p.desc||"—"),"Метка: "+(p.badge||"—"),"Цена партии: "+p.price+" сомони","Цена за дополнительную единицу: "+p.unitPrice+" сомони","Минимум: "+p.min,"Единица: "+p.unit,"Состав: "+(p.ingredients.join(", ")||"не указан"),"Фото: "+(p.image||"не задано")].join("\n");
  return sendText(chatId,body,{reply_markup:productEditKeyboard(id)});
}
async function showProductCatalogMenu(chatId){
  const catalog=await getProductCatalog();
  return sendText(chatId,"🧾 Редактирование каталога LEPÍ\nВыбери товар:",{reply_markup:productSelectKeyboard(catalog)});
}
async function beginProductEdit(chatId,id,field){
  const prompts={photo:"Отправь новое фото товара одним сообщением.",name:"Отправь новое название товара.",description:"Отправь новое описание товара.",category:"Отправь новую категорию.",badge:"Отправь новую короткую метку товара.",price:"Введи цену за минимальную партию (только число, сомони).",unit_price:"Введи цену за дополнительную единицу (только число, сомони).",unit:"Напиши единицу товара, например: 10 штук.",min:"Введи новое минимальное количество целым числом. Размер ценовой партии тоже изменится.",ingredients:"Отправь состав: каждый ингредиент с новой строки. Чтобы очистить состав, отправь —",image_position:"Введи положение фото, например: 50% 50%."};
  if(!prompts[field])throw new Error("Unsupported field");
  PRODUCT_EDIT_SESSIONS.set(chatId,{productId:id,field});
  return sendText(chatId,prompts[field]+"\n\nДля отмены нажми «Отмена».",{reply_markup:{keyboard:[[{text:"Отмена"}]],resize_keyboard:true,one_time_keyboard:true}});
}
async function handleProductEditMessage(message,chatId,pending){
  const text=String(message.text||"").trim();
  if(text==="Отмена"||text==="/cancel"){
    PRODUCT_EDIT_SESSIONS.delete(chatId);
    return sendText(chatId,"Изменение отменено.",{reply_markup:{keyboard:[[{text:"Наличие товаров"},{text:"Каталог товаров"}],[{text:"Отзывы"}]],resize_keyboard:true}});
  }
  try{
    const fields={};
    if(pending.field==="photo"){
      if(!message.photo?.length)return sendText(chatId,"Отправь фотографию товара или нажми «Отмена».");
      fields.image_url=await saveProductPhotoToSupabase(message.photo[message.photo.length-1].file_id,pending.productId);
    }else{
      if(!text)return sendText(chatId,"Пустое значение. Отправь текст или нажми «Отмена».");
      if(pending.field==="price"||pending.field==="unit_price"){
        const value=Number(text.replace(",","."));
        if(!Number.isFinite(value)||value<0||value>100000)return sendText(chatId,"Введи корректную цену от 0 до 100000.");
        fields[pending.field==="price"?"price":"unit_price"]=value;
      }else if(pending.field==="min"){
        const value=Number(text);
        if(!Number.isSafeInteger(value)||value<1||value>200)return sendText(chatId,"Минимум должен быть целым числом от 1 до 200.");
        fields.min_quantity=value;fields.bundle_size=value;
      }else if(pending.field==="ingredients"){
        fields.ingredients=text==="—"?[]:text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean).slice(0,40);
        if(fields.ingredients.some(x=>x.length>120))return sendText(chatId,"Каждый пункт состава должен быть не длиннее 120 символов.");
      }else{
        const limits={name:120,description:1000,category:60,badge:60,unit:60,image_position:40};
        if(text.length>(limits[pending.field]||120))return sendText(chatId,"Слишком длинное значение.");
        fields[pending.field==="description"?"description":pending.field]=text;
      }
    }
    await updateProductCatalog(pending.productId,fields);
    PRODUCT_EDIT_SESSIONS.delete(chatId);
    await sendText(chatId,"✅ Изменение сохранено. Каталог сайта обновится автоматически.",{reply_markup:{keyboard:[[{text:"Наличие товаров"},{text:"Каталог товаров"}],[{text:"Отзывы"}]],resize_keyboard:true}});
    return showProductEditor(chatId,pending.productId);
  }catch(error){
    console.error("Product edit failed:",error.message);
    return sendText(chatId,"❌ Не удалось сохранить изменение. Попробуй ещё раз или нажми «Отмена».");
  }
}

async function showProductStatusMenu(chatId){
  const statuses=await getProductStatuses();
  await sendText(chatId,"📦 Наличие товаров\nВыбери статус под каждым товаром:");
  for(let i=0;i<PRODUCTS.length;i++){
    const product=PRODUCTS[i];
    await sendText(chatId,productStatusText(product.id,statuses),{
      reply_markup:productStatusKeyboard(product.id,statuses)
    });
    if(i<PRODUCTS.length-1) await new Promise(resolve=>setTimeout(resolve,1050));
  }
}
function orderFulfillmentKeyboard(orderId){
  return {inline_keyboard:[[
    {text:"🚚 Доставка",callback_data:`ful:${orderId}:delivery`},
    {text:"🏠 Самовывоз",callback_data:`ful:${orderId}:pickup`}
  ]]};
}
function orderStatusKeyboard(orderId,status,fulfillmentType){
  const rows=[["accepted","preparing","ready"]];
  if(fulfillmentType==="delivery")rows.push(["courier","completed","cancelled"]);
  else rows.push(["completed","cancelled"]);
  return {inline_keyboard:rows.map(row=>row.map(key=>({text:(status===key?"✓ ":"")+(key==="completed"&&fulfillmentType==="pickup"?"Забран клиентом":ORDER_STATUSES[key]),callback_data:`ord:${orderId}:${key}`})))};
}
async function createTrackedOrder(order){
  const token=crypto.randomBytes(24).toString("hex");
  const orderNumber="LEPI-"+Date.now().toString(36).toUpperCase();
  const rows=await dbRequest("orders?select=id,order_number,tracking_token",{
    method:"POST",headers:{"Content-Type":"application/json",Prefer:"return=representation"},
    body:JSON.stringify({order_number:orderNumber,tracking_token:token,customer_name:order.name,customer_phone:order.phone||null,customer_address:order.address||null,comment:order.comment||null,user_id:order.userId||null,items:order.items,total:order.total,status:"new",fulfillment_type:null,status_updated_at:new Date().toISOString()})
  });
  if(!rows||!rows[0]||!rows[0].id)throw new Error("Order tracking record was not created");
  return {...rows[0],url:`${ALLOWED_ORIGIN.replace(/\/+$/,"")}/track.html?token=${token}`};
}
async function updateTrackedOrderFulfillment(orderId,fulfillmentType){
  if(!Object.hasOwn(FULFILLMENT_TYPES,fulfillmentType))throw new Error("Invalid fulfillment type");
  const existing=await dbRequest(`orders?id=eq.${encodeURIComponent(orderId)}&select=id,order_number,fulfillment_type`);
  if(!existing||!existing[0])throw new Error("Order not found");
  if(existing[0].fulfillment_type&&existing[0].fulfillment_type!==fulfillmentType){
    throw new Error("Способ получения уже выбран: "+FULFILLMENT_TYPES[existing[0].fulfillment_type]);
  }
  const rows=await dbRequest(`orders?id=eq.${encodeURIComponent(orderId)}&select=id,order_number,status,fulfillment_type`,{
    method:"PATCH",headers:{"Content-Type":"application/json",Prefer:"return=representation"},
    body:JSON.stringify({fulfillment_type:fulfillmentType,status_updated_at:new Date().toISOString()})
  });
  if(!rows||!rows[0])throw new Error("Order not found");
  return rows[0];
}
async function updateTrackedOrderStatus(orderId,status){
  if(!Object.hasOwn(ORDER_STATUSES,status))throw new Error("Invalid order status");
  const current=await dbRequest(`orders?id=eq.${encodeURIComponent(orderId)}&select=id,order_number,fulfillment_type`);
  if(!current||!current[0])throw new Error("Order not found");
  if(!current[0].fulfillment_type)throw new Error("Сначала выберите способ получения");
  if(status==="courier"&&current[0].fulfillment_type!=="delivery")throw new Error("Курьер доступен только для доставки");
  const rows=await dbRequest(`orders?id=eq.${encodeURIComponent(orderId)}&select=id,order_number,status,fulfillment_type`,{
    method:"PATCH",headers:{"Content-Type":"application/json",Prefer:"return=representation"},
    body:JSON.stringify({status,status_updated_at:new Date().toISOString()})
  });
  if(!rows||!rows[0])throw new Error("Order not found");
  return rows[0];
}
async function getTrackedOrder(token){
  const rows=await dbRequest(`orders?tracking_token=eq.${encodeURIComponent(token)}&select=order_number,customer_name,items,total,status,fulfillment_type,created_at,status_updated_at`);
  return rows&&rows[0]?rows[0]:null;
}


async function getReviews() {
  return dbRequest(
    "reviews?select=id,name,review_text,photo_url,created_at&order=created_at.desc"
  );
}

async function saveProductPhotoToSupabase(fileId,productId){
  const fileInfo=await telegram("getFile",{file_id:fileId});
  if(!fileInfo.file_path)throw new Error("Telegram photo path missing");
  const download=await fetch("https://api.telegram.org/file/bot"+BOT_TOKEN+"/"+fileInfo.file_path,{signal:AbortSignal.timeout(60000)});
  if(!download.ok)throw new Error("Could not download product photo");
  const buffer=Buffer.from(await download.arrayBuffer());
  if(!buffer.length||buffer.length>8*1024*1024)throw new Error("Photo must be smaller than 8 MB");
  const ext=(fileInfo.file_path.split(".").pop()||"jpg").toLowerCase();
  const types={jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png",webp:"image/webp"};
  const contentType=types[ext]||"image/jpeg",safeExt=types[ext]?ext:"jpg";
  const path="products/"+productId+"/"+Date.now()+"-"+crypto.randomBytes(4).toString("hex")+"."+safeExt;
  const response=await fetch(SUPABASE_URL+"/storage/v1/object/product-images/"+path,{
    method:"POST",headers:supabaseHeaders({"Content-Type":contentType,"x-upsert":"false"}),
    body:buffer,signal:AbortSignal.timeout(60000)
  });
  if(!response.ok)throw new Error("Product image upload failed: "+(await response.text()));
  return SUPABASE_URL+"/storage/v1/object/public/product-images/"+path;
}

async function savePhotoToSupabase(fileId) {
  const fileInfo = await telegram("getFile", {
    file_id: fileId
  });

  if (!fileInfo.file_path) {
    throw new Error("Telegram photo path missing");
  }

  const downloadUrl =
    `https://api.telegram.org/file/bot${BOT_TOKEN}/${fileInfo.file_path}`;

  const photoResponse = await fetch(downloadUrl, {
    signal: AbortSignal.timeout(60000)
  });

  if (!photoResponse.ok) {
    throw new Error("Could not download photo from Telegram");
  }

  const imageBuffer = Buffer.from(
    await photoResponse.arrayBuffer()
  );

  // Ограничиваем размер загружаемого файла.
  if (imageBuffer.length > 8 * 1024 * 1024) {
    throw new Error("Photo is larger than 8 MB");
  }

  const extension = (
    fileInfo.file_path.split(".").pop() || "jpg"
  ).toLowerCase();

  const allowedExtensions = ["jpg", "jpeg", "png", "webp"];

  const safeExtension = allowedExtensions.includes(extension)
    ? extension
    : "jpg";

  const contentType = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp"
  }[safeExtension];

  const objectPath =
    `reviews/${Date.now()}-${Math.random()
      .toString(36).slice(2, 10)}.${safeExtension}`;

  const uploadResponse = await fetch(
    `${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${objectPath}`,
    {
      method: "POST",
      headers: supabaseHeaders({
        "Content-Type": contentType,
        "x-upsert": "false"
      }),
      body: imageBuffer,
      signal: AbortSignal.timeout(60000)
    }
  );

  if (!uploadResponse.ok) {
    const details = await uploadResponse.text();
    throw new Error(
      `Photo upload failed ${uploadResponse.status}: ${details}`
    );
  }

  return (
    `${SUPABASE_URL}/storage/v1/object/public/` +
    `${SUPABASE_BUCKET}/${objectPath}`
  );
}

async function addReview(name, text, photoUrl) {
  const rows = await dbRequest("reviews", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Prefer: "return=representation"
    },
    body: JSON.stringify({
      name,
      review_text: text,
      photo_url: photoUrl
    })
  });

  if (!rows || !rows[0]) {
    throw new Error("Review was not saved");
  }

  return rows[0];
}

async function deleteReview(id) {
  const rows = await dbRequest(
    `reviews?id=eq.${encodeURIComponent(id)}&select=id`,
    {
      method: "DELETE",
      headers: { Prefer: "return=representation" }
    }
  );

  return Array.isArray(rows) && rows.length > 0;
}

async function showReviews(chatId) {
  const reviews = await getReviews();

  if (!reviews.length) {
    return sendText(chatId, "Пока отзывов нет.", {
      reply_markup: {
        keyboard: [[{ text: "Наличие товаров" }, { text: "Каталог товаров" }], [{ text: "Отзывы" }]],
        resize_keyboard: true
      }
    });
  }

  await sendText(chatId, `Всего отзывов: ${reviews.length}`);

  for (const review of reviews) {
    const caption = [
      `👤 ${review.name}`,
      "",
      review.review_text,
      "",
      `ID: ${review.id}`
    ].join("\n").slice(0, 1000);

    const keyboard = {
      inline_keyboard: [[{
        text: "🗑 Удалить",
        callback_data: `del:${review.id}`
      }]]
    };

    if (review.photo_url) {
      await telegram("sendPhoto", {
        chat_id: chatId,
        photo: review.photo_url,
        caption,
        reply_markup: keyboard
      });
    } else {
      await sendText(chatId, caption, {
        reply_markup: keyboard
      });
    }
  }
}

async function handleUpdate(update) {
  const message = update.message;

  if (message) {
    const chatId = String(message.chat.id);
    const userId = String(message.from?.id || "");

    if (!isAdmin(chatId, userId)) return;

    const text = (message.text || "").trim();

    if (text === "/start") {
      return sendText(
        chatId,
        "LEPÍ — панель управления.\n\n" +
        "Для изменения наличия нажми «Наличие товаров».\n" +
        "Для редактирования фото, названий, описаний и цен нажми «Каталог товаров».\n" +
        "Для работы с отзывами отправь фотографию с подписью:\n" +
        "первая строка — имя клиента\n" +
        "вторая и следующие строки — текст отзыва.\n\n" +
        "Нажми «Отзывы», чтобы посмотреть и удалить отзывы.",
        {
          reply_markup: {
            keyboard: [[{ text: "Наличие товаров" }, { text: "Каталог товаров" }], [{ text: "Отзывы" }]],
            resize_keyboard: true
          }
        }
      );
    }

    const pendingEdit=PRODUCT_EDIT_SESSIONS.get(chatId);
    if(pendingEdit)return handleProductEditMessage(message,chatId,pendingEdit);
    if(text==="Каталог товаров"||text==="/products"){try{return await showProductCatalogMenu(chatId)}catch(error){console.error("Could not show product catalog:",error.message);return sendText(chatId,"Не удалось загрузить каталог товаров.")}}
    if(text==="Наличие товаров"||text==="/stock"){try{return await showProductStatusMenu(chatId)}catch(error){console.error("Could not show product statuses:",error.message);return sendText(chatId,"Не удалось загрузить наличие. Проверь таблицу product_statuses в Supabase.")}}
    if (text === "Отзывы" || text === "/reviews") {
      try {
        return await showReviews(chatId);
      } catch (error) {
        console.error("Could not show reviews:", error.message);
        return sendText(
          chatId,
          "Не удалось загрузить отзывы. Проверь настройки Supabase."
        );
      }
    }

    if (message.photo?.length) {
      const caption = (message.caption || "").trim();
      const lines = caption.split(/\r?\n/);
      const name = (lines.shift() || "").trim();
      const reviewText = lines.join("\n").trim();

      if (!name || !reviewText) {
        return sendText(
          chatId,
          "Добавь подпись к фотографии в формате:\n" +
          "Имя клиента\nТекст отзыва"
        );
      }

      try {
        const largestPhoto =
          message.photo[message.photo.length - 1];

        const photoUrl = await savePhotoToSupabase(
          largestPhoto.file_id
        );

        const review = await addReview(
          name.slice(0, 100),
          reviewText.slice(0, 3000),
          photoUrl
        );

        return sendText(
          chatId,
          `✅ Отзыв ${review.name} сохранён.`
        );
      } catch (error) {
        console.error("Could not save review:", error.message);
        return sendText(
          chatId,
          "❌ Не удалось сохранить отзыв. " +
          "Проверь настройки Supabase и попробуй ещё раз."
        );
      }
    }

    return sendText(
      chatId,
      "Отправь фото с подписью или нажми «Отзывы»."
    );
  }

  const callback = update.callback_query;
  if (!callback) return;

  const chatId = String(callback.message?.chat?.id || "");
  const userId = String(callback.from?.id || "");

  if (!isAdmin(chatId, userId)) {
    return telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Нет доступа.",
      show_alert: true
    });
  }

  if(callback.data==="plist"){await telegram("answerCallbackQuery",{callback_query_id:callback.id});return showProductCatalogMenu(chatId);}
  const selectProduct=/^pselect:([a-z0-9_-]+)$/.exec(callback.data||"");
  if(selectProduct){await telegram("answerCallbackQuery",{callback_query_id:callback.id});try{return await showProductEditor(chatId,selectProduct[1])}catch(error){console.error("Product editor error:",error.message);return sendText(chatId,"Не удалось открыть товар.")}}
  const editProduct=/^pedit:([a-z0-9_-]+):(photo|name|description|category|badge|price|unit_price|unit|min|ingredients|image_position)$/.exec(callback.data||"");
  if(editProduct){await telegram("answerCallbackQuery",{callback_query_id:callback.id});try{return await beginProductEdit(chatId,editProduct[1],editProduct[2])}catch(error){console.error("Product edit start error:",error.message);return sendText(chatId,"Не удалось начать редактирование.")}}
  const fulfillmentMatch=/^ful:([0-9a-f-]{36}):(delivery|pickup)$/.exec(callback.data||"");
  if(fulfillmentMatch){
    const [,orderId,fulfillmentType]=fulfillmentMatch;
    try{
      const updated=await updateTrackedOrderFulfillment(orderId,fulfillmentType);
      const baseText=String(callback.message?.text||"").split("\n\n🚚 Способ получения:")[0];
      const modeLabel=FULFILLMENT_TYPES[fulfillmentType];
      await telegram("editMessageText",{chat_id:chatId,message_id:callback.message.message_id,text:baseText+"\n\n🚚 Способ получения: "+modeLabel+"\n\n📦 Текущий статус: "+ORDER_STATUSES.new,reply_markup:orderStatusKeyboard(orderId,"new",fulfillmentType)});
      await telegram("answerCallbackQuery",{callback_query_id:callback.id,text:"Выбран способ: "+modeLabel});
      await Promise.all(CHAT_IDS.filter(id=>id!==chatId).map(id=>sendText(id,"📦 "+updated.order_number+" — способ получения: "+modeLabel)));
    }catch(error){
      console.error("Could not set order fulfillment:",error.message);
      await telegram("answerCallbackQuery",{callback_query_id:callback.id,text:"Не удалось выбрать способ получения.",show_alert:true});
    }
    return;
  }

  const orderMatch=/^ord:([0-9a-f-]{36}):(accepted|preparing|ready|courier|completed|cancelled)$/.exec(callback.data||"");
  if(orderMatch){
    const [,orderId,nextStatus]=orderMatch;
    try{
      const updated=await updateTrackedOrderStatus(orderId,nextStatus);
      const baseText=String(callback.message?.text||"").split("\n\n📦 Текущий статус:")[0];
      const mode=updated.fulfillment_type;
      const statusLabel=nextStatus==="completed"&&mode==="pickup"?"Забран клиентом":ORDER_STATUSES[nextStatus];
      await telegram("editMessageText",{chat_id:chatId,message_id:callback.message.message_id,text:baseText+"\n\n📦 Текущий статус: "+statusLabel,reply_markup:orderStatusKeyboard(orderId,nextStatus,mode)});
      await telegram("answerCallbackQuery",{callback_query_id:callback.id,text:"Статус "+updated.order_number+": "+ORDER_STATUSES[nextStatus]});
      await Promise.all(CHAT_IDS.filter(id=>id!==chatId).map(id=>sendText(id,"📦 "+updated.order_number+" — новый статус: "+ORDER_STATUSES[nextStatus])));
    }catch(error){
      console.error("Could not update order status:",error.message);
      await telegram("answerCallbackQuery",{callback_query_id:callback.id,text:"Не удалось обновить статус заказа.",show_alert:true});
    }
    return;
  }

  const stockMatch=/^stock:([a-z0-9_-]+):(available|preorder|unavailable)$/.exec(callback.data||"");
  if(stockMatch){
    const [,productId,status]=stockMatch;
    // Сразу закрываем индикатор загрузки Telegram, не дожидаясь ответа базы данных.
    try{
      await telegram("answerCallbackQuery",{
        callback_query_id:callback.id,
        text:"Сохраняю изменение…"
      });
    }catch(error){
      console.error("Could not acknowledge stock callback:",error.message);
    }
    try{
      await setProductStatus(productId,status);
      const statuses=await getProductStatuses();
      await telegram("editMessageText",{
        chat_id:chatId,
        message_id:callback.message.message_id,
        text:productStatusText(productId,statuses),
        reply_markup:productStatusKeyboard(productId,statuses)
      });
    }catch(error){
      console.error("Could not update product status:",error.message);
      try{
        const statuses=await getProductStatuses();
        await telegram("editMessageText",{
          chat_id:chatId,
          message_id:callback.message.message_id,
          text:productStatusText(productId,statuses)+"\n\n⚠️ Не удалось сохранить изменение. Попробуй ещё раз.",
          reply_markup:productStatusKeyboard(productId,statuses)
        });
      }catch(updateError){
        console.error("Could not refresh stock menu after error:",updateError.message);
      }
    }
    return;
  }
  const match = /^del:(\d+)$/.exec(callback.data || "");

  if (!match) {
    return telegram("answerCallbackQuery", {
      callback_query_id: callback.id
    });
  }

  try {
    const deleted = await deleteReview(match[1]);

    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: deleted ? "Отзыв удалён." : "Отзыв уже не найден."
    });

    if (deleted) {
      await telegram("editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: callback.message.message_id,
        reply_markup: { inline_keyboard: [] }
      });
    }
  } catch (error) {
    console.error("Could not delete review:", error.message);

    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Не удалось удалить отзыв.",
      show_alert: true
    });
  }
}

async function pollTelegram() {
  if (polling || !BOT_TOKEN || CHAT_IDS.length !== 2) return;

  polling = true;

  try {
    await telegram("deleteWebhook", {
      drop_pending_updates: false
    });

    while (true) {
      try {
        const updates = await telegram("getUpdates", {
          offset,
          timeout: 25,
          allowed_updates: ["message", "callback_query"]
        });

        for (const update of updates) {
          offset = update.update_id + 1;

          try {
            await handleUpdate(update);
          } catch (error) {
            console.error(
              "Telegram update error:",
              error.message
            );
          }
        }
      } catch (error) {
        console.error(
          "Telegram polling error:",
          error.message
        );

        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }
  } catch (error) {
    console.error(
      "Telegram bot startup error:",
      error.message
    );
  } finally {
    polling = false;
  }
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  res.setHeader("X-Content-Type-Options","nosniff");
  res.setHeader("X-Frame-Options","DENY");
  res.setHeader("Referrer-Policy","no-referrer");
  res.setHeader("Permissions-Policy","camera=(), microphone=(), geolocation=()");
  res.setHeader("Strict-Transport-Security","max-age=31536000; includeSubDomains");
  res.setHeader("Cache-Control","no-store");
  res.setHeader(
    "Content-Type",
    "application/json; charset=utf-8"
  );
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Order-Request-Id"
  );
  res.setHeader("Access-Control-Max-Age", "86400");

  if (origin && ALLOWED_ORIGIN && origin !== ALLOWED_ORIGIN) {
    res.writeHead(403);
    return res.end(JSON.stringify({
      error: "Origin not allowed"
    }));
  }

  if (origin && ALLOWED_ORIGIN) {
    res.setHeader(
      "Access-Control-Allow-Origin",
      ALLOWED_ORIGIN
    );
    res.setHeader("Vary", "Origin");
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const pathname = new URL(req.url, "http://localhost").pathname;

  if(req.method==="POST"&&pathname==="/telegram/webhook"){
    if(!TELEGRAM_WEBHOOK_SECRET || req.headers["x-telegram-bot-api-secret-token"]!==TELEGRAM_WEBHOOK_SECRET){
      res.writeHead(403);
      return res.end(JSON.stringify({error:"Forbidden"}));
    }
    try{
      let body="";
      for await(const chunk of req){
        body+=chunk;
        if(body.length>1000000){
          res.writeHead(413);
          return res.end(JSON.stringify({error:"Update too large"}));
        }
      }
      const update=JSON.parse(body);
      await handleUpdate(update);
      res.writeHead(200,{"Cache-Control":"no-store"});
      return res.end("OK");
    }catch(error){
      console.error("Telegram webhook update error:",error.message);
      res.writeHead(200,{"Cache-Control":"no-store"});
      return res.end("OK");
    }
  }

if(req.method==="GET"&&pathname==="/api/products"){
    const limit=rateLimit(req,"catalog",60,60*1000);
    if(!limit.allowed)return sendJson(res,429,{error:"Too many requests"},{"Retry-After":String(limit.retryAfter)});
    try{
      const catalog=await getProductCatalog();
      return sendJson(res,200,{products:Object.values(catalog).map(p=>({id:p.id,name:p.name,category:p.category,desc:p.desc,badge:p.badge,price:p.price,unitPrice:p.unitPrice,unit:p.unit,min:p.min,mode:p.mode,image:p.image,pos:p.pos,ingredients:p.ingredients}))});
    }catch(error){console.error("Could not load product catalog:",error.message);return sendJson(res,503,{error:"Product catalog unavailable"});}
  }

  if(req.method==="GET"&&pathname==="/api/product-statuses"){
    const limit=rateLimit(req,"statuses",60,60*1000);
    if(!limit.allowed)return sendJson(res,429,{error:"Too many requests"},{"Retry-After":String(limit.retryAfter)});
    try{const statuses=await getProductStatuses();return sendJson(res,200,{statuses})}
    catch(error){console.error("Could not load product statuses:",error.message);return sendJson(res,503,{error:"Product statuses unavailable"})}
  }

  if(req.method==="GET"&&pathname==="/api/account/orders"){
    const limit=rateLimit(req,"account-orders",30,60*1000);
    if(!limit.allowed)return sendJson(res,429,{error:"Too many requests"},{"Retry-After":String(limit.retryAfter)});
    const authHeader=String(req.headers.authorization||"");
    const accessToken=authHeader.startsWith("Bearer ")?authHeader.slice(7):"";
    if(!accessToken)return sendJson(res,401,{error:"Требуется вход в аккаунт."});
    try{
      const identity=await fetch(SUPABASE_URL+"/auth/v1/user",{headers:{apikey:SUPABASE_KEY,Authorization:"Bearer "+accessToken},signal:AbortSignal.timeout(10000)});
      if(!identity.ok)return sendJson(res,401,{error:"Сессия истекла. Войдите снова."});
      const user=await identity.json();
      const orders=await dbRequest("orders?user_id=eq."+encodeURIComponent(user.id)+"&select=id,order_number,tracking_token,customer_name,items,total,status,fulfillment_type,created_at,status_updated_at&order=created_at.desc&limit=100");
      return sendJson(res,200,{orders:(orders||[]).map(order=>({...order,trackingUrl:ALLOWED_ORIGIN.replace(/\/+$/,"")+"/track.html?token="+order.tracking_token}))});
    }catch(error){console.error("Could not load account orders:",error.message);return sendJson(res,503,{error:"История заказов временно недоступна."})}
  }

  if(req.method==="GET"&&pathname==="/api/track"){
    const limit=rateLimit(req,"tracking",30,60*1000);
    if(!limit.allowed)return sendJson(res,429,{error:"Too many requests"},{"Retry-After":String(limit.retryAfter)});
    const token=new URL(req.url,"http://localhost").searchParams.get("token")||"";
    if(!/^[a-f0-9]{48}$/.test(token)){res.writeHead(400);return res.end(JSON.stringify({error:"Invalid tracking link"}))}
    try{
      const order=await getTrackedOrder(token);
      if(!order){res.writeHead(404);return res.end(JSON.stringify({error:"Order not found"}))}
      res.writeHead(200,{"Cache-Control":"no-store"});
      return res.end(JSON.stringify({order:{orderNumber:order.order_number,customerName:order.customer_name,items:order.items,total:order.total,status:order.status,fulfillmentType:order.fulfillment_type,createdAt:order.created_at,updatedAt:order.status_updated_at}}));
    }catch(error){
      console.error("Could not load tracked order:",error.message);
      res.writeHead(503);return res.end(JSON.stringify({error:"Tracking temporarily unavailable"}));
    }
  }

  if (req.method === "GET" && pathname === "/api/reviews") {
    const limit=rateLimit(req,"reviews",30,60*1000);
    if(!limit.allowed)return sendJson(res,429,{error:"Too many requests"},{"Retry-After":String(limit.retryAfter)});
    try {
      const reviews = await getReviews();

      res.writeHead(200, {
        "Cache-Control": "no-store"
      });

      return res.end(JSON.stringify({
        reviews: reviews.map(review => ({
          id: review.id,
          name: review.name,
          text: review.review_text,
          photo: review.photo_url,
          createdAt: review.created_at
        }))
      }));
    } catch (error) {
      console.error(
        "Could not load reviews:",
        error.message
      );

      res.writeHead(500);
      return res.end(JSON.stringify({
        error: "Could not load reviews"
      }));
    }
  }

  if(req.method!=="POST"||pathname!=="/api/order"){
    return sendJson(res,404,{error:"Not found"});
  }
  if(!BOT_TOKEN||CHAT_IDS.length!==2||!ALLOWED_ORIGIN){
    console.error("Configuration error: check required environment variables");
    return sendJson(res,500,{error:"Server not configured"});
  }
  if(origin && origin!==ALLOWED_ORIGIN)return sendJson(res,403,{error:"Origin not allowed"});
  if(!/^application\/json(?:;|$)/i.test(String(req.headers["content-type"]||"")))return sendJson(res,415,{error:"Content-Type must be application/json"});
  const limit=rateLimit(req,"orders",5,RATE_WINDOW_MS);
  if(!limit.allowed)return sendJson(res,429,{error:"Слишком много попыток оформления. Попробуйте позже."},{"Retry-After":String(limit.retryAfter)});
  const requestId=String(req.headers["x-order-request-id"]||"");
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))return sendJson(res,400,{error:"Missing or invalid order request ID"});
  try{
    let body="",bytes=0;
    for await(const chunk of req){
      bytes+=Buffer.byteLength(chunk);
      if(bytes>20000)return sendJson(res,413,{error:"Order too large"});
      body+=chunk;
    }
    let order;
    try{order=JSON.parse(body)}catch{return sendJson(res,400,{error:"Invalid JSON"})}
    const authHeader=String(req.headers.authorization||"");
    const accessToken=authHeader.startsWith("Bearer ")?authHeader.slice(7):"";
    if(accessToken){
      try{
        const identity=await fetch(SUPABASE_URL+"/auth/v1/user",{headers:{apikey:SUPABASE_KEY,Authorization:"Bearer "+accessToken},signal:AbortSignal.timeout(10000)});
        if(!identity.ok)return sendJson(res,401,{error:"Сессия аккаунта истекла. Войдите снова."});
        const user=await identity.json();
        order.userId=user.id;
      }catch(error){console.error("Could not verify order account:",error.message);return sendJson(res,503,{error:"Не удалось проверить аккаунт."})}
    }
    const catalog=await getProductCatalog();
    const checked=validateOrderPayload(order,catalog);
    if(checked.error)return sendJson(res,400,{error:checked.error});
    const fingerprint=crypto.createHash("sha256").update(JSON.stringify(order)).digest("hex");
    const now=Date.now();
    for(const [key,value] of ORDER_REQUESTS)if(value.expiresAt<=now)ORDER_REQUESTS.delete(key);
    if(ORDER_REQUESTS.size>=5000&&!ORDER_REQUESTS.has(requestId)){
      const oldest=ORDER_REQUESTS.keys().next().value;
      if(oldest)ORDER_REQUESTS.delete(oldest);
    }
    let record=ORDER_REQUESTS.get(requestId);
    if(record&&record.fingerprint!==fingerprint)return sendJson(res,409,{error:"Request ID already used for a different order"});
    if(!record){
      record={fingerprint,promise:null,response:null,expiresAt:now+ORDER_REQUEST_TTL,trackingAttempted:false,trackedOrder:null,sentRecipients:new Set()};
      ORDER_REQUESTS.set(requestId,record);
    }
    if(record.promise){
      const result=await record.promise;
      return sendJson(res,result.status,result.body);
    }
    if(record.response&&record.response.status===200)return sendJson(res,record.response.status,record.response.body);
    record.promise=processOrderPayload(order,record,catalog).catch(error=>{
      console.error("Order processing failed:",error.message);
      return {status:500,body:{error:"Could not process order"}};
    });
    const result=await record.promise;
    record.promise=null;
    record.response=result;
    record.expiresAt=Date.now()+ORDER_REQUEST_TTL;
    return sendJson(res,result.status,result.body);
  }catch(error){
    console.error("Order request failed:",error.message);
    return sendJson(res,400,{error:"Invalid order request"});
  }
});

async function startTelegram(){
  if(!BOT_TOKEN || CHAT_IDS.length!==2){
    console.error("Telegram bot configuration is incomplete.");
    return;
  }
  if(TELEGRAM_WEBHOOK_SECRET && RENDER_EXTERNAL_URL){
    try{
      const url=RENDER_EXTERNAL_URL.replace(/\/+$/,"")+"/telegram/webhook";
      await telegram("setWebhook",{
        url,
        secret_token:TELEGRAM_WEBHOOK_SECRET,
        allowed_updates:["message","callback_query"],
        drop_pending_updates:false
      });
      console.log("Telegram webhook configured:",url);
    }catch(error){
      console.error("Could not configure Telegram webhook:",error.message);
      console.warn("Falling back to long polling.");
      pollTelegram();
    }
    return;
  }
  console.warn("Webhook secret or Render URL missing; falling back to long polling.");
  pollTelegram();
}

server.listen(PORT, "0.0.0.0", () => {
  console.log(`LEPI orders server listening on ${PORT}`);
  getProductCatalog().then(catalog=>console.info("LEPI product catalog ready:",Object.keys(catalog).length)).catch(error=>console.error("LEPI product catalog startup check failed:",error.message));
  startTelegram();
});
