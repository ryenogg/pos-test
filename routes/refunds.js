const express = require("express");
const {refundCents}=require("../lib/quantity");

// Additive, owner-only refund archive. This endpoint does not modify inventory;
// stock movement must be handled by a separate transactional checkout workflow.
module.exports = function refundsRouter(db, requireOwner) {
  const router = express.Router();
  const validId = v => typeof v === "string" && v.length > 0 && v.length <= 200;
  const validMoney = v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100000000;

  router.get("/", requireOwner, (_req, res) => {
    try {
      const rows = db.prepare("SELECT metadata_json FROM refunds ORDER BY date,id").all();
      res.json({ ok: true, refunds: rows.map(row => JSON.parse(row.metadata_json)) });
    } catch (e) {
      console.error("List refunds failed", e);
      res.status(500).json({ ok: false, error: "Unable to load refunds" });
    }
  });

  router.post("/", requireOwner, (req, res) => {
    const r = req.body;
    if (!r || !validId(r.id) || !Number.isSafeInteger(r.no) || r.no <= 0 ||
        typeof r.date !== "string" || !Number.isFinite(Date.parse(r.date)) ||
        !Number.isSafeInteger(r.saleNo) || r.saleNo <= 0 ||
        !validMoney(r.amount) || !["cash", "ewallet"].includes(r.method) ||
        !Array.isArray(r.lines) || r.lines.length === 0 || r.lines.length > 500 ||
        !r.lines.every(l => l && typeof l.name === "string" && l.name.length > 0 &&
          validMoney(l.price) && Number.isSafeInteger(l.qty) && l.qty > 0)) {
      return res.status(400).json({ ok: false, error: "Invalid refund record" });
    }
    try {
      const previous = db.prepare("SELECT metadata_json FROM refunds WHERE id=?").get(r.id);
      if (previous) {
        if (JSON.stringify(JSON.parse(previous.metadata_json)) !== JSON.stringify(r))
          return res.status(409).json({ ok: false, error: "Refund ID already exists with different details" });
        return res.json({ ok: true, id: r.id, alreadyExists: true });
      }
      db.prepare("INSERT INTO refunds (id,sale_id,date,amount,reason,cashier_id,cashier_name,created_at,metadata_json) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(r.id, null, r.date, Math.round(r.amount * 100), r.reason || null,
          r.cashierId || null, r.by || null, new Date().toISOString(), JSON.stringify(r));
      return res.status(201).json({ ok: true, id: r.id, alreadyExists: false });
    } catch (e) {
      console.error("Save refund failed", e);
      return res.status(500).json({ ok: false, error: "Unable to save refund" });
    }
  });

  // New refunds use the original server sale, never client prices or stock.
  router.post("/process", requireOwner, (req,res) => {
    const q=req.body;
    if (!q || !validId(q.id) || !Number.isSafeInteger(q.saleNo) || typeof q.restock !== "boolean" ||
        typeof q.reason !== "string" || !q.reason.trim() || !Array.isArray(q.lines) || !q.lines.length ||
        q.lines.length>500 || !q.lines.every(l=>l && Number.isSafeInteger(l.lineIndex) && l.lineIndex>=0 && Number.isSafeInteger(l.qty) && l.qty>0) ||
        new Set(q.lines.map(l=>l.lineIndex)).size!==q.lines.length)
      return res.status(400).json({ok:false,error:"Invalid refund request"});
    try {
      const result=db.transaction(()=>{
        const old=db.prepare("SELECT metadata_json FROM refunds WHERE id=?").get(q.id);
        if(old) return {refund:JSON.parse(old.metadata_json),alreadyExists:true};
        const row=db.prepare("SELECT id,metadata_json FROM sales WHERE receipt_no=?").get(q.saleNo);
        if(!row) throw new Error("Original server receipt not found");
        const sale=JSON.parse(row.metadata_json);
        const history=db.prepare("SELECT metadata_json FROM refunds").all().map(r=>JSON.parse(r.metadata_json));
        const previous=history.filter(r=>r.saleNo===q.saleNo);
        const lines=[];
        const updates=new Map();
        for(const l of q.lines){
          const original=sale.lines[l.lineIndex];
          const prior=previous.reduce((n,r)=>n+(r.lines||[]).filter(x=>x.lineIndex===l.lineIndex).reduce((a,x)=>a+x.qty,0),0);
          if(!original || prior+l.qty>original.qty) throw new Error("Refund exceeds original quantity");
          const measured=Number.isSafeInteger(original.lineTotalCents) && Number.isSafeInteger(original.baseQty);
          const refundLine={...original,lineIndex:l.lineIndex,qty:l.qty,prior};
          if(measured){
            refundLine.baseQty=l.qty;
            refundLine.lineTotalCents=refundCents(original.lineTotalCents,original.baseQty,prior,l.qty);
          }
          lines.push(refundLine);
          if(!q.restock || original.custom) continue;
          const id=String(original.id);
          const p=updates.get(id)||db.prepare("SELECT * FROM products WHERE id=?").get(id);
          if(!p) throw new Error("Product missing: "+original.name+"; restore product or choose no restock");
          const batches=JSON.parse(p.batches_json||"[]");
          if(batches.length && batches.reduce((n,b)=>n+b.qty,0)!==p.stock) throw new Error("Stock batch mismatch: "+p.name);
          const taken=Array.isArray(original.taken)?original.taken:[];
          let skip=prior, remaining=l.qty;
          const parts=[];
          for(const t of [...taken].reverse()){
            const skipped=Math.min(skip,t.qty); skip-=skipped;
            const qty=Math.min(remaining,t.qty-skipped);
            if(qty>0){parts.push({...t,qty});remaining-=qty;}
          }
          if(remaining) parts.push({date:"",cost:original.cost,qty:remaining});
          if(batches.length || taken.length){
            if(!batches.length && p.stock>0) batches.push({date:"",qty:p.stock,cost:p.cost==null?null:p.cost/100});
            for(const t of parts){
              const date=t.date||"", cost=t.cost??null;
              const b=batches.find(x=>(x.date||"")===date && (x.cost??null)===cost);
              if(b)b.qty+=t.qty;else batches.push({date,cost,qty:t.qty});
            }
          }
          p.stock+=l.qty;p.batches_json=JSON.stringify(batches);updates.set(id,p);
        }
        const method=sale.method==="ewallet"?"ewallet":"cash";
        if(method==="ewallet" && (typeof q.reference!=="string" || !q.reference.trim())) throw new Error("Refund reference required");
        const date=new Date().toISOString();
        const refund={id:q.id,no:Math.max(0,...history.map(r=>Number(r.no)||0))+1,date,saleNo:q.saleNo,method,reference:q.reference||"",reason:q.reason,note:q.note||"",restock:q.restock,lines,amount:lines.reduce((n,l)=>n+(l.lineTotalCents ?? Math.round(l.price*100)*l.qty),0)/100,shiftId:q.shiftId||null,cashierId:null,by:"Owner"};
        for(const [id,p] of updates){
          const meta=JSON.parse(p.metadata_json||"{}");meta.stock=p.stock;meta.batches=JSON.parse(p.batches_json);
          db.prepare("UPDATE products SET stock=?,batches_json=?,metadata_json=?,updated_at=? WHERE id=?").run(p.stock,p.batches_json,JSON.stringify(meta),date,id);
        }
        db.prepare("INSERT INTO refunds (id,sale_id,date,amount,reason,cashier_id,cashier_name,created_at,metadata_json) VALUES (?,?,?,?,?,?,?,?,?)").run(refund.id,row.id,date,Math.round(refund.amount*100),refund.reason,null,"Owner",date,JSON.stringify(refund));
        return {refund,alreadyExists:false};
      }).immediate();
      res.json({ok:true,...result});
    } catch(e){console.error("Refund transaction failed",e);res.status(409).json({ok:false,error:e.message});}
  });
  return router;
};
