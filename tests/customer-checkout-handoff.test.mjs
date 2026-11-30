import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const js=ts.transpileModule(readFileSync('app/upload/PlanSelector.tsx','utf8'),{
 compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}
}).outputText;
const url='https://example.myshopify.com/cart/123:1?attributes%5B_timeease_checkout_binding%5D=synthetic';
function harness(checkoutReady,checkoutResponse){
 const exports={},state=[],requests=[],redirects=[];
 let slot=0;
 const jsx=(type,props)=>({type,props});
 vm.runInNewContext(js,{exports,URL,FormData,window:{location:{assign:value=>redirects.push(value)}},
  fetch:async(path,options)=>{
   requests.push({path,options});
   return {ok:true,json:async()=>path==='/api/intake'?{id:'fixture',quote:{amountUsd:9},checkoutReady}:checkoutResponse};
  },
  require:name=>name==='react'?{useState(initial){
   const i=slot++;
   if(!(i in state))state[i]=initial;
   return [state[i],value=>{state[i]=value;}];
  }}:{jsx,jsxs:jsx}
 });
 const draw=()=>{slot=0;return exports.default();};
 function find(node,predicate){
  if(Array.isArray(node))return node.map(x=>find(x,predicate)).find(Boolean);
  if(!node||typeof node!=='object')return;
  if(predicate(node))return node;
  return find(node.props.children,predicate);
 }
 const button=(tree,label)=>find(tree,n=>n.type==='button'&&String(n.props.children).includes(label));
 async function quote(){
  find(draw(),n=>n.type==='input').props.onChange({target:{files:[new File(['PDF'],'invoice.pdf')]}});
  await button(draw(),'Upload & calculate').props.onClick();
  return draw();
 }
 return {quote,draw,button,requests,redirects};
}
test('customer confirms the server quote before opening a bound Shopify cart',async()=>{
 const app=harness(true,{id:'fixture',amountUsd:9,checkoutUrl:url});
 const quoted=await app.quote();
 assert.deepEqual(app.requests.map(r=>r.path),['/api/intake']);
 await app.button(quoted,'Continue to Shopify checkout').props.onClick();
 assert.equal(app.requests[1].path,'/api/checkout');
 assert.equal(app.requests[1].options.method,'POST');
 assert.deepEqual(JSON.parse(app.requests[1].options.body),{id:'fixture'});
 assert.deepEqual(app.redirects,[url]);
});
test('closed checkout, quote changes and foreign URLs do not leave TimeEase',async()=>{
 const closed=harness(false,{});
 assert.equal(closed.button(await closed.quote(),'Continue to Shopify checkout'),undefined);
 for(const response of [{id:'fixture',amountUsd:10,checkoutUrl:url},
  {id:'fixture',amountUsd:9,checkoutUrl:'https://example.myshopify.com.invalid/cart/123:1'}]){
  const app=harness(true,response);
  await app.button(await app.quote(),'Continue to Shopify checkout').props.onClick();
  assert.equal(app.redirects.length,0);
  assert.equal(app.button(app.draw(),'Continue to Shopify checkout').props.disabled,false);
 }
});
