"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {senderProof}=require("./franchisePdfIntake");
const {eligible,processRow}=require("./franchiseDiaryOutbox");
const secret="fixture-secret",now=2000000000,archive="fixture-archive";
function fixture(){
  const row=["FCS-FF-2026-0001","FF","Fixture","City","Province","03001234567","","","Received — Under Review","fixture-id","","","Pending — Not Sent"];
  const file={id:"fixture-id",parents:[archive],mimeType:"application/pdf",size:"15",md5Checksum:"fixture-md5",properties:{fcs_pdf_sha256:"fixture-sha",fcs_pdf_md5:"fixture-md5",fcs_pdf_bytes:"15",fcs_received_epoch:String(now-60),fcs_sender_hmac:senderProof(row[5],secret)}};
  let sends=0,status="";
  const deps={secret,now,archive,clock:()=>now,getFile:async()=>file,setFileState:async(_,state)=>{file.properties.fcs_diary_send_state=state;},send:async(phone,body)=>{sends++;assert.equal(phone,"923001234567");assert.match(body,/FCS-FF-2026-0001/);return "fixture-message";},setSheetStatus:async(_,s)=>{status=s;}};
  return {row,file,deps,stats:()=>({sends,status})};
}
test("verified sender and registered original are required",()=>{
  const f=fixture();assert.ok(eligible(f.row,f.file,f.deps));
  f.row[5]="03111234567";assert.equal(eligible(f.row,f.file,f.deps),null);
});
test("expired window or unarchived file prevents send",async()=>{
  const f=fixture();f.file.properties.fcs_received_epoch=String(now-86400);
  assert.equal(await processRow(f.row,f.deps),"review");assert.equal(f.stats().sends,0);
  f.file.properties.fcs_received_epoch=String(now-60);f.file.parents=[];
  assert.equal(await processRow(f.row,f.deps),"review");assert.equal(f.stats().sends,0);
});
test("send accepted once and reconcile on repeat",async()=>{
  const f=fixture();assert.equal(await processRow(f.row,f.deps),"accepted");
  assert.equal(await processRow(f.row,f.deps),"reconciled");
  assert.deepEqual(f.stats(),{sends:1,status:"Accepted by Meta"});
});
test("ambiguous send is retained for review, never blindly retried",async()=>{
  const f=fixture();let attempts=0;f.deps.send=async()=>{attempts++;throw Error("timeout");};
  assert.equal(await processRow(f.row,f.deps),"review");assert.equal(await processRow(f.row,f.deps),"review");assert.equal(attempts,1);
});
test("only registered applications with valid diary numbers are acknowledged",async()=>{
  const f=fixture();f.row[0]="fake";assert.equal(await processRow(f.row,f.deps),"review");assert.equal(f.stats().sends,0);
});
