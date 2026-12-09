"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { isFranchisePdf, persistApplication, validatePdf, eventKey, captureFranchisePdf } = require("./franchisePdfIntake");
const pdf = Buffer.from("%PDF-1.7\nfixture\n%%EOF");
const message = { id:"fixture-event", type:"document", document:{ id:"fixture-media", filename:"FCSFranchise app form (1).pdf", mime_type:"application/pdf" } };
function fixture({ existing = [], badChecksum = false, folder = {driveId:"test-drive"}, fail = false } = {}) {
  let uploads = 0, downloads = 0;
  const drive = {files:{
    get: async()=>({data:{mimeType:"application/vnd.google-apps.folder",capabilities:{canAddChildren:true},...folder}}),
    list: async()=>({data:{files:existing}}),
    create: async({requestBody,media})=>{
      uploads++;
      if(fail) throw Error("storage failure");
      const chunks=[];for await(const chunk of media.body)chunks.push(chunk);
      const bytes=Buffer.concat(chunks);
      assert.deepEqual(bytes,pdf);
      return {data:{id:"fixture-file",size:String(bytes.length),md5Checksum:badChecksum?"wrong":crypto.createHash("md5").update(bytes).digest("hex"),properties:requestBody.properties}};
    }
  }};
  const download=async(url)=>{ downloads++; return url.includes("graph.facebook.com")?Buffer.from(JSON.stringify({url:"https://lookaside.fbsbx.com/media",mime_type:"application/pdf"})):pdf;};
  return {deps:{drive,folderId:"fixture-folder",token:"fixture-token",download},stats:()=>({uploads,downloads})};
}
test("only explicitly identified application PDFs are ingested",()=>{
  assert.equal(isFranchisePdf(message),true);
  assert.equal(isFranchisePdf({...message,document:{...message.document,filename:"FCS City Business Center app form.pdf"}}),true);
  assert.equal(isFranchisePdf({...message,document:{...message.document,filename:"resume.pdf"}}),false);
  assert.equal(isFranchisePdf({...message,document:{...message.document,filename:"personal.pdf",caption:"FCS-FF"}}),true);
  assert.equal(isFranchisePdf({...message,document:{...message.document,mime_type:"image/jpeg"}}),false);
});
test("invalid bytes rejected",()=>assert.throws(()=>validatePdf(Buffer.from("not a PDF"))));
test("preserve original bytes and verify checksum",async()=>{
  const f=fixture();
  assert.deepEqual(await persistApplication(message,f.deps),{fileId:"fixture-file",duplicate:false});
  assert.deepEqual(f.stats(),{uploads:1,downloads:2});
});
test("same webhook already archived does not upload again",async()=>{
  const f=fixture({existing:[{id:"archived",size:"20",md5Checksum:"example",properties:{fcs_event_sha256:eventKey(message),fcs_pdf_sha256:validatePdf(pdf),fcs_pdf_md5:"example",fcs_pdf_bytes:"20"}}]});
  assert.deepEqual(await persistApplication(message,f.deps),{fileId:"archived",duplicate:true});
  assert.deepEqual(f.stats(),{uploads:0,downloads:0});
});
test("corrupt storage response and storage failure never report success",async()=>{
  await assert.rejects(persistApplication(message,fixture({badChecksum:true}).deps));
  await assert.rejects(persistApplication(message,fixture({fail:true}).deps));
});
test("service account cannot use a My Drive folder without configured user OAuth",async()=>{
  const f=fixture({folder:{driveId:undefined}});
  await assert.rejects(persistApplication(message,f.deps));
  assert.deepEqual(f.stats(),{uploads:0,downloads:0});
});
test("concurrent retry shares one in-process upload",async()=>{
  const f=fixture();
  await Promise.all([captureFranchisePdf(message,f.deps),captureFranchisePdf(message,f.deps)]);
  assert.equal(f.stats().uploads,1);
});
