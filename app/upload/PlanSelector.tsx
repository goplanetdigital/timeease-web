"use client";
import {useState,type ChangeEvent} from "react";

export default function PlanSelector(){
 const [files,setFiles]=useState<File[]>([]);
 const [tier,setTier]=useState<"basic"|"complex"|"batch">("basic");
 const [busy,setBusy]=useState(false);
 const [message,setMessage]=useState("");
 const [quote,setQuote]=useState<number|null>(null);
 const [checkoutReady,setCheckoutReady]=useState(false);
 const [intakeId,setIntakeId]=useState("");
 const reset=()=>{setMessage("");setQuote(null);setCheckoutReady(false);setIntakeId("");};
 const onFiles=(e:ChangeEvent<HTMLInputElement>)=>{setFiles(Array.from(e.target.files||[]));reset();};
 async function submit(){
  if(!files.length){setMessage("Choose at least one PDF invoice first.");return;}
  if(intakeId)return;
  setBusy(true);setMessage("");setQuote(null);setCheckoutReady(false);
  try{
   const form=new FormData();form.set("service","invoice");form.set("tier",tier);
   for(const f of files)form.append("files",f);
   const res=await fetch("/api/intake",{method:"POST",body:form,cache:"no-store"});
   const data=await res.json();
   if(!res.ok)throw new Error(data.error||"Upload failed");
   if(typeof data.id!=="string"||!Number.isSafeInteger(data.quote?.amountUsd))throw new Error("Invalid server quote response");
   setIntakeId(data.id);
   setQuote(data.quote.amountUsd);
   setCheckoutReady(data.checkoutReady===true);
   setMessage(data.checkoutReady===true
    ?"Your files were uploaded securely. Review the quote before continuing to Shopify."
    :"Your files were uploaded securely. Checkout is temporarily unavailable. No payment has been taken.");
  }catch(err){setMessage(err instanceof Error?err.message:"Upload failed");}
  finally{setBusy(false);}
 }
 async function checkout(){
  if(!intakeId||quote===null||!checkoutReady||busy)return;
  setBusy(true);setMessage("");
  try{
   const res=await fetch("/api/checkout",{method:"POST",
    headers:{"Content-Type":"application/json"},body:JSON.stringify({id:intakeId}),cache:"no-store"});
   if(!res.ok)throw Error("CHECKOUT_UNAVAILABLE");
   const data=await res.json();
   if(data.id!==intakeId||data.amountUsd!==quote||typeof data.checkoutUrl!=="string")
    throw Error("CHECKOUT_QUOTE_MISMATCH");
   const url=new URL(data.checkoutUrl);
   if(url.protocol!=="https:"||url.username||url.password||url.port||
      !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(url.hostname)||!url.pathname.startsWith("/cart/"))
    throw Error("CHECKOUT_URL_INVALID");
   window.location.assign(url.href);
  }catch{
   setMessage("Shopify checkout could not be opened. Your quote is still shown. Please try again.");
   setBusy(false);
  }
 }
 return <section className="plan-checker">
  <div className="eyebrow">Upload first · Secure processing</div>
  <h2>Upload your invoice PDF</h2>
  <p>Select your files first. TimeEase checks the upload and calculates the price before payment.</p>
  <div className="plan-question"><strong>PDF invoice files (maximum 100 files, 3 MB total)</strong>
   <input type="file" accept=".pdf,application/pdf" multiple onChange={onFiles} aria-label="Select invoice PDF files" disabled={busy}/>
   <p>{files.length?files.length+" file(s) selected":"No files selected"}</p>
  </div>
  <div className="plan-question"><strong>Processing level</strong>
   <div className="choice-row">
    {(["basic","complex","batch"] as const).map(x=><button key={x} type="button" className={tier===x?"choice active":"choice"} disabled={busy} onClick={()=>{setTier(x);reset();}}>{x[0].toUpperCase()+x.slice(1)}</button>)}
   </div>
  </div>
  <div className="plan-result"><div><span className="card-kicker">Upload and quote</span><h2>{quote===null?"Price calculated after upload":"US$"+quote}</h2><p>Review the price before continuing to Shopify.</p></div>
   {intakeId&&checkoutReady
    ?<button type="button" className="button primary" disabled={busy} onClick={checkout}>{busy?"Opening Shopify…":"Continue to Shopify checkout →"}</button>
    :<button type="button" className="button primary" disabled={busy||!files.length||!!intakeId} onClick={submit}>{busy?"Uploading...":intakeId?"Upload complete ✓":"Upload & calculate price →"}</button>}
  </div>
  {message&&<p className="note" role="status">{message}</p>}
  {intakeId&&<p className="note">Upload reference: <code>{intakeId}</code></p>}
 </section>;
}
