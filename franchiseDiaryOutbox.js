"use strict";
const crypto = require("node:crypto");
const { makeDrive, normalizePhone, senderProof } = require("./franchisePdfIntake");
const HEADERS = ["Diary Number","Application Type","Applicant Name","City","Province","WhatsApp / Mobile","Original Application No.","Registered At (PKT)","Status","PDF File ID","Original PDF Link","Acknowledgement Message","Message Status","Remarks"];
const TAB = "Franchise_Diary_Register";
const WINDOW = 23 * 3600 + 50 * 60;
function eligible(row, file, { secret, archive, now }) {
  const diary = String(row[0] || "");
  const phone = normalizePhone(row[5]);
  const p = file.properties || {};
  const epoch = Number(p.fcs_received_epoch);
  if (!/^FCS-(FF|CBC)-\d{4}-\d{4,}$/.test(diary) || row[8] !== "Received — Under Review" ||
      !phone || !secret || !archive || row[9] !== file.id || file.trashed ||
      !file.parents?.includes(archive) || file.mimeType !== "application/pdf" ||
      !p.fcs_pdf_sha256 || !file.md5Checksum || p.fcs_pdf_md5 !== file.md5Checksum ||
      p.fcs_pdf_bytes !== String(file.size) || !Number.isSafeInteger(epoch) ||
      now < epoch || now - epoch >= WINDOW || p.fcs_sender_hmac !== senderProof(phone, secret)) return null;
  return { diary, phone };
}
function messageText(diary) {
  return "FCS EXPRESS PAKISTAN\n\nآپ کی مکمل درخواست موصول ہو چکی ہے اور کمپنی کے ریکارڈ میں درج کر دی گئی ہے۔\n\nApplication Diary No: " + diary + "\n\nبراہِ کرم یہ نمبر محفوظ رکھیں۔ آپ کی درخواست زیرِ غور ہے۔\n\nآمنہ طارق\nBusiness Development Manager\nFCS Express Pakistan";
}
async function processRow(row, deps) {
  if (row[12] !== "Pending — Not Sent" || !row[9]) return "skip";
  const file = await deps.getFile(row[9]);
  const target = eligible(row, file, deps);
  if (!target) return "review";
  const p = file.properties || {};
  const sent = "accepted:" + target.diary;
  const claimed = "sending:" + target.diary;
  if (p.fcs_diary_send_state === sent) {
    await deps.setSheetStatus(row, "Accepted by Meta");
    return "reconciled";
  }
  if (p.fcs_diary_send_state) return "review"; // never blindly resend an uncertain delivery
  // The Drive marker survives process restarts. Run with exactly one worker;
  // Drive property updates are not a distributed compare-and-set.
  await deps.setFileState(file.id, claimed);
  const readback = await deps.getFile(file.id);
  if (readback.properties?.fcs_diary_send_state !== claimed ||
      !eligible(row, readback, {...deps, now:deps.clock()})) return "review";
  try {
    const id = await deps.send(target.phone, messageText(target.diary));
    if (!id) return "review";
    await deps.setFileState(file.id, sent, crypto.createHash("sha256").update(id).digest("hex"));
  } catch {
    return "review"; // retained sending marker; manual reconciliation required
  }
  await deps.setSheetStatus(row, "Accepted by Meta");
  return "accepted";
}
function makeDeps() {
  const { sheets } = require("./googleSheets");
  const drive = makeDrive();
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const secret = process.env.META_APP_SECRET;
  const archive = process.env.FRANCHISE_ARCHIVE_FOLDER_ID;
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.PHONE_NUMBER_ID;
  if (!spreadsheetId || !secret || !archive || !token || !/^\d+$/.test(phoneId || "")) throw Error("Diary sending configuration incomplete");
  const clock = () => Math.floor(Date.now()/1000);
  const getFile = async (id) => (await drive.files.get({fileId:id,supportsAllDrives:true,fields:"id,parents,trashed,mimeType,properties,size,md5Checksum"})).data;
  return { clock, now:clock(), secret, archive, getFile,
    getRows: async()=> {
      const result = await sheets.spreadsheets.values.get({spreadsheetId,range:TAB+"!A1:N3000"});
      const rows=result.data.values||[];
      if(!HEADERS.every((h,i)=>rows[0]?.[i]===h)) throw Error("Unexpected diary header");
      return rows.slice(1);
    },
    setFileState: async (id,state,receipt) => {
      const f=await getFile(id);
      await drive.files.update({fileId:id,supportsAllDrives:true,requestBody:{properties:{...f.properties,fcs_diary_send_state:state,...(receipt?{fcs_diary_receipt_sha256:receipt}:{})}},fields:"id"});
    },
    setSheetStatus: async (row,status)=>{
      const result=await sheets.spreadsheets.values.get({spreadsheetId,range:TAB+"!A1:N3000"});
      const rows=result.data.values||[];
      const matches=rows.map((r,i)=>({r,i})).filter(({r})=>r[0]===row[0]&&r[9]===row[9]);
      if(matches.length!==1||matches[0].r[12]!=="Pending — Not Sent")return;
      await sheets.spreadsheets.values.update({spreadsheetId,range:TAB+"!M"+(matches[0].i+1),valueInputOption:"RAW",requestBody:{values:[[status]]}});
    },
    send: async (phone,body)=>{
      const r=await fetch("https://graph.facebook.com/v21.0/"+phoneId+"/messages",{
        method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
        body:JSON.stringify({messaging_product:"whatsapp",recipient_type:"individual",to:phone,type:"text",text:{body,preview_url:false}}),
        redirect:"error",signal:AbortSignal.timeout(10000)
      });
      if(!r.ok)throw Error("Meta send not confirmed");
      return (await r.json()).messages?.[0]?.id;
    }
  };
}
let busy=false;
async function runDiaryOutbox() {
  if(busy||process.env.FRANCHISE_DIARY_SEND_ENABLED!=="true")return;
  busy=true;
  try {
    const deps=makeDeps();
    const rows=await deps.getRows();
    const seen=new Set();
    for(const row of rows){
      if(!row[0]||!row[9]||seen.has(row[9])||rows.filter(r=>r[0]===row[0]||r[9]===row[9]).length!==1)continue;
      seen.add(row[9]);
      try{ await processRow(row,{...deps,now:deps.clock()}); }catch{ console.error("Diary acknowledgement needs review"); }
    }
  }catch{console.error("Diary outbox unavailable");}finally{busy=false;}
}
function startDiaryOutbox(){
  if(process.env.FRANCHISE_DIARY_SEND_ENABLED!=="true")return;
  const timer=setInterval(()=>void runDiaryOutbox(),60000);
  timer.unref();
}
module.exports={eligible,processRow,messageText,startDiaryOutbox};
