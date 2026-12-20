import { PDFDocument } from 'pdf-lib';
import { read,validId } from './ops-store.js';
import { downloadNovaPoshtaMarking } from './nova-poshta.js';

// Copy original pages, never redraw barcodes or create a shipment.
export async function combine(pages,format) {
  const bundle=await PDFDocument.create();
  let bytes=0;
  for (const page of pages) {
    bytes+=page.byteLength;
    if (bytes>4000000 || Buffer.from(page).subarray(0,5).toString()!=='%PDF-') throw new Error('invalid_label');
    const pdf=await PDFDocument.load(page,{updateMetadata:false});
    if (pdf.getPageCount()!==1) throw new Error('unexpected_label_count');
    const {width,height}=pdf.getPage(0).getSize();
    if (format==='zebra' && [width,height].some(x=>Math.abs(x-100*72/25.4)>8)) throw new Error('unexpected_paper');
    const [copy]=await bundle.copyPages(pdf,[0]);
    bundle.addPage(copy);
  }
  const out=await bundle.save();
  if (out.length>4000000) throw new Error('print_too_large');
  return Buffer.from(out).toString('base64');
}

export async function labels(store,items,format,download=downloadNovaPoshtaMarking) {
  if (!['a4','zebra'].includes(format) || !Array.isArray(items) || !items.length || items.length>6 ||
      !items.every(x=>validId(x?.id) && x.id.startsWith('MIVA-IG-') && typeof x.ttn==='string' && /^\d{14}$/.test(x.ttn)) ||
      new Set(items.map(x=>x.ttn)).size!==items.length) return null;
  const orders=await Promise.all(items.map(x=>read(store,'orders/'+x.id+'.json')));
  if (orders.some((o,i)=>!o || o.id!==items[i].id || o.ttn!==items[i].ttn || o.cancelledAt || o.status==='cancelled')) return null;
  const pages=await Promise.all(orders.map(async o=>(await download(o.ttn,format)).bytes));
  return combine(pages,format);
}
