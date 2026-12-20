export type Row = {
  id:string; day:string; created:string; site:boolean; cancelled:boolean; number:string
  name:string; phone:string; handle:string; city:string; branch:string; color:string; items:string
  ttn:string; total:number; advance:number; cod:number; payment:string; carrier:string; project:string
  first:string; final:string; checked:string; warning:string
  issued?:string; shipped?:string; pickup?:boolean; pickupSince?:string; received?:string; refused?:string; returned?:string
  editable?:boolean; updated?:string; cancelledAt?:string; carrierAt?:string; checkboxAt?:string
}
export type Session = {token:string; expires:number}
export type Snapshot = {today:string; checked:string; health:string; cash?:string; rows:Row[]; missing:number}
export const demo = new URLSearchParams(location.search).has('demo')
export const money = (n:number) => Number.isFinite(n) ? n.toLocaleString('uk-UA',{maximumFractionDigits:2})+' ₴' : '—'
export const total = (list:Row[],key:'total'|'advance'|'cod'='total') => list.reduce((n,r)=>n+Math.round((r[key]||0)*100),0)/100
export const day = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Kyiv'}).format(new Date())
export const shift = (date:string,n:number) => new Date(Date.parse(date+'T12:00Z')+n*86400000).toISOString().slice(0,10)
export const date = (d:string,full=false) => d ? new Date(d).toLocaleString('uk-UA',{timeZone:'Europe/Kyiv', day:'2-digit',
  month:'2-digit',...(full ? {hour:'2-digit',minute:'2-digit'} : {})}) : '—'
export const digits = (s:string) => s.replace(/\D/g,'')
export const customer = (r:Row) => digits(r.phone).slice(-9) || r.id
export const initials = (name:string) => name.trim().split(/\s+/).slice(0,2).map(s=>s[0]).join('').toUpperCase() || 'М'
export const states = ['Нові','ТТН створено','У дорозі','Отримано','Відмова','Скасовано','Повернення','Уточнюється','На пошті']
export const status = (r:Row) => r.cancelled ? 5 : r.project==='returned' ? 6 : r.pickup && r.carrier==='transit' ? 8 :
  ({received:3,refused:4,transit:2,prepared:1,unavailable:7,unknown:7} as Record<string,number>)[r.carrier] ?? (r.ttn ? 1 : 0)
export function matches(r:Row,term:string) {
  const raw = term.trim().toLowerCase()
  if (/^[\d ()+-]+$/.test(raw) && digits(raw)) {
    const n=digits(raw)
    return [digits(r.phone),r.ttn,r.number,r.id].some(v=>v.includes(n))
  }
  return [r.name,r.id,r.handle,r.city,r.color,r.items,r.number].join(' ').toLowerCase().includes(raw.replace(/^@/,''))
}

export async function api<T>(action:string, data:object={}):Promise<T> {
  const res = await fetch('/.netlify/functions/miva-hub',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action,...data}),cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(22000)})
  if(!res.ok) throw new Error(res.status===401 ? 'auth' : 'unavailable')
  return res.json()
}

export async function cards(token:string,ids:string[],alive:()=>boolean,progress?:(rows:Row[],done:number)=>void) {
  const rows:Row[]=[]
  for(let i=0;i<ids.length;i+=20){
    if(!alive()) throw new Error('cancel')
    const page=await api<{rows:Row[]}>('cards',{token,ids:ids.slice(i,i+20)})
    rows.push(...page.rows)
    if(alive())progress?.([...rows],Math.min(ids.length,i+20))
  }
  return rows.sort((a,b)=>b.created.localeCompare(a.created))
}

export async function snapshot(token:string,days:number,alive:()=>boolean):Promise<Snapshot>{
  if(demo) return (await import('./demo')).sample()
  const info=await api<Omit<Snapshot,'rows'|'missing'>&{ids:string[]}>('list',{token,days})
  const rows=await cards(token,info.ids,alive)
  return {...info,rows,missing:info.ids.length-rows.length}
}
