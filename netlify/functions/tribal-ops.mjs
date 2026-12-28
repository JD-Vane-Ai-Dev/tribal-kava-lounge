import { getStore } from "@netlify/blobs";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";

export const VALID_HOSTS = new Set(["thetribalkavalounge.com","www.thetribalkavalounge.com","localhost","127.0.0.1"]);
const OWNER_HASH = "55bd3dd2719cd20c233e76f865d1f2adfb06b1b0559f9a2720405e9f64ef733c";
const TYPES = ["inquiry","vendor","post"];
const STATUSES = {
 inquiry:["new","contacted","quoted","pending","booked","closed"],
 vendor:["idea","invited","applied","approved","declined"],
 post:["draft","needs_review","approved","published","archived"]
};
const HEADERS={"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"};
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:HEADERS});
const safe=(v,max=300)=>typeof v==="string"?v.slice(0,max).trim():"";
const validID=(v)=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f-]{27,36}$/i.test(v);
export function authorized(req){
 const bearer=(req.headers.get("authorization")||"").replace(/^Bearer\s+/i,"");
 if(!bearer||bearer.length>128)return false;
 const actual=createHash("sha256").update(bearer).digest();
 const expected=Buffer.from(OWNER_HASH,"hex");
 return timingSafeEqual(actual,expected);
}
function sanitize(o,type){
 const out={};
 const fields=type==="inquiry"
  ?{name:160,contact:220,email:220,phone:40,eventType:100,date:24,startTime:8,duration:60,setupStyle:100,flexibility:100,guests:8,extras:350,status:30,followUp:24,notes:1500,source:120,quoteAmount:30,depositAmount:30,depositUrl:550,depositStatus:30,depositReference:160,bookingConfirmed:4}
  :type==="vendor"
  ?{name:160,category:120,contact:220,status:30,followUp:24,notes:1500}
  :{platform:80,campaign:120,caption:1500,status:30,scheduledFor:32,approvedAt:32,publishedUrl:400,notes:1000};
 for(const [name,max] of Object.entries(fields))out[name]=safe(o[name],max);
 if(!STATUSES[type].includes(out.status))out.status=STATUSES[type][0];
 if(type==="post"&&out.publishedUrl&&!/^https:\/\/[a-z0-9.-]+\//i.test(out.publishedUrl))out.publishedUrl="";
 if(type==="inquiry"){
  // Do not silently strip untrusted links: the owner must see a validation error.
  if(!["not_requested","awaiting_payment","paid_verified","waived"].includes(out.depositStatus))out.depositStatus="not_requested";
  if(out.bookingConfirmed!=="yes")out.bookingConfirmed="";
 }
 return out;
}
export function validateInquiryBooking(fields) {
 if(fields.depositUrl&&!/^https:\/\/(buy|checkout|invoice)\.stripe\.com\/[a-z0-9/_?=&%-]+$/i.test(fields.depositUrl))
  return "Payment link must be an official Stripe-hosted URL.";
 if(fields.depositStatus==="paid_verified"&&!fields.depositReference)
  return "Enter a real payment receipt reference before marking a deposit verified.";
 if(fields.status!=="booked")return "";
 const amount=(fields.quoteAmount||"").replace(/^\$/,"").trim();
 if(!/^\d+(?:\.\d{1,2})?$/.test(amount)||Number(amount)<=0
  ||!/^\d{4}-\d{2}-\d{2}$/.test(fields.date||"")
  ||!/^([01]\d|2[0-3]):[0-5]\d$/.test(fields.startTime||"")
  ||fields.bookingConfirmed!=="yes"
  ||!["paid_verified","waived"].includes(fields.depositStatus))
  return "Booking requires a dated, priced quote, owner confirmation and a verified deposit or explicit waiver.";
 return "";
}
export default async function handler(req) {
 let u;
 try{u=new URL(req.url);}catch{return json({error:"Invalid URL"},400);}
 if(!VALID_HOSTS.has(u.hostname.toLowerCase()))return json({error:"Unavailable on preview hosts"},404);
 if(!authorized(req))return json({error:"Owner code required"},401);
 const origin=req.headers.get("origin");
 if(origin&&origin!==u.origin)return json({error:"Cross-origin action blocked"},403);
 const store=getStore("tribal-owner-workspace-v1");
 try{
  if(req.method==="GET"){
   const records=[];let cursor;let pageCount=0;
   do{
    const batch=await store.list({prefix:"v1/",cursor});
    for(const blob of batch.blobs||[]){
     if(records.length>=500)break;
     const record=await store.get(blob.key,{type:"json"});
     if(record&&TYPES.includes(record.type))records.push(record);
    }
    cursor=batch.cursor;pageCount++;
   }while(cursor&&pageCount<15&&records.length<500);
   return json({records,partial:Boolean(cursor),source:"Owner-managed Studio plus verified Netlify private-event forms"});
  }
  if(req.method!=="POST")return json({error:"Method not allowed"},405);
  if(!(req.headers.get("content-type")||"").startsWith("application/json"))return json({error:"JSON required"},415);
  const raw=await req.text();
  if(raw.length>12000)return json({error:"Payload too large"},413);
  let o;
  try{o=JSON.parse(raw);}catch{return json({error:"Invalid JSON"},400);}
  if(!o||!TYPES.includes(o.type))return json({error:"Invalid record type"},400);
  if(o.action==="delete"){
   if(!validID(o.id))return json({error:"Invalid record ID"},400);
   await store.delete("v1/"+o.type+"/"+o.id);
   return json({ok:true});
  }
  if(o.action!=="save")return json({error:"Invalid operation"},400);
  const id=validID(o.id)?o.id:randomUUID();
  const key="v1/"+o.type+"/"+id;
  const previous=validID(o.id)?await store.get(key,{type:"json"}):null;
  if(validID(o.id)&&!previous)return json({error:"Record no longer exists"},404);
  const fields=sanitize(o,o.type);
  if(o.type==="inquiry"){
   const bookingError=validateInquiryBooking(fields);
   if(bookingError)return json({error:bookingError},422);
  }
  const record={id,type:o.type,...fields,
   ...(previous?.externalSubmissionId?{externalSubmissionId:previous.externalSubmissionId}:{}),
   ...(previous?.importedAt?{importedAt:previous.importedAt}:{}),
   createdAt:previous?.createdAt||new Date().toISOString(),updatedAt:new Date().toISOString()};
  await store.setJSON(key,record);
  return json({ok:true,record});
 }catch(err){
  console.error("Owner workspace request failed",err?.name||"unknown");
  return json({error:"Workspace storage unavailable"},503);
 }
}

