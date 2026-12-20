import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, ChevronRight, Copy, ExternalLink, Globe, Instagram, PackageOpen, X } from 'lucide-react'
import { Card } from './Shell'
import { api, date, demo, money, status, states, initials, total, type Row } from './data'
import { palette } from './Overview'
import { Operations, printable } from './Actions'

export function Modal({close,children,title}:{close:()=>void;children:ReactNode;title:string}){
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    const el=dialog.current!
    el.showModal()
    return ()=>el.close()
  },[])
  return <dialog ref={dialog} onCancel={close} aria-label={title} onClick={e=>{if(e.target===dialog.current) close()}}>
    <div className="drawer">
      <div className="row spread"><h2>{title}</h2><button className="icon" aria-label="Закрити" onClick={close}><X size={20}/></button></div>
      {children}
    </div>
  </dialog>
}

export function CopyText({value}:{value:string}){
  const [msg,setMsg]=useState('')
  return <button className="copy" onClick={async()=>{
    try{await navigator.clipboard.writeText(value);setMsg('Скопійовано')}
    catch{setMsg('Скопіюйте вручну')}
    setTimeout(()=>setMsg(''),2000)
  }}>{value} <Copy size={14}/>{msg && <small>{msg}</small>}</button>
}

export function List({rows,open,clients,issues,selection}:{rows:Row[];open:(r:Row)=>void;clients?:Map<string,Row[]>;issues?:boolean;selection?:Row[]}){
  const [limit,setLimit]=useState(15)
  const items=clients ? [...clients.values()].map(list=>list[0]) : rows
  if(!items.length) return <div className="empty"><PackageOpen/><b>Нічого не знайдено</b><span>Змініть період або фільтри.</span></div>
  return <>
    <div className="grid head"><span>Клієнт</span><span>{clients?'Останнє замовлення':'Замовлення'}</span><span>{clients?'Кількість':'ТТН'}</span><span>Сума</span><span>{clients?'Телефон':'Стан'}</span></div>
    {items.slice(0,limit).map((r,i)=>{
      const s=status(r),group=clients && [...clients.values()][i]
      const Source=r.site?Globe:Instagram
      const selected=selection?.some(item=>item.id===r.id)
      return <button className="grid order" key={r.id} onClick={()=>open(r)}
          disabled={!!selection&&(!printable(r)||(!selected&&selection.length>=6))} aria-pressed={selected}>
        {selection && <span className="pick">{selected?'✓':''}</span>}
        <span className="row person"><i className={'avatar a'+i%4}>{initials(r.name)}</i><span className="cut">
          <b>{r.name||'Без імені'}</b><small><Source size={13}/> {r.city|| (r.site?'Сайт':'Instagram')}</small></span></span>
        <span className="cut item"><span>{r.color||r.items||r.id}</span><small>{date(r.created,true)}
          {r.ttn && <span className="suffix"> · …{r.ttn.slice(-4)}</span>}</small></span>
        <span className="tracking">{group?group.length:r.ttn||'—'}</span>
        <b className="price">{money(group?total(group.filter(x=>!x.cancelled)):r.total)}</b>
        <span className="state">{group?r.phone||'—':<><span className={'pill s'+s}><i className="dot" style={{background:palette[s]}}/>{states[s]}</span>
          {r.warning && <AlertTriangle size={15} className="warn"/>}</>}</span><ChevronRight size={16}/>
        {issues && <span className="reason">{r.warning}</span>}
      </button>
    })}
    {items.length>limit && <button className="more" onClick={()=>setLimit(limit+25)}>Показати ще · {items.length-limit}</button>}
  </>
}
const projects:Record<string,string>={waiting:'Очікує видачі',done:'Завершено',missing:'Не знайдено',error:'Помилка',conflict:'Розбіжність',
  unverified:'Потрібна звірка',returned:'Повернення',cancelled:'Скасовано'}
const payments:Record<string,string>={success:'Оплачено',reversed:'Повернено',failure:'Не оплачено',expired:'Рахунок прострочено',processing:'В обробці',hold:'Резерв коштів'}
function Receipt({id}:{id:string}){
  if(!id) return <>Не підтверджено</>
  return demo ? <>Є чек · демо</> : <a target="_blank" rel="noreferrer" href={'https://check.checkbox.ua/'+id}>Відкрити чек <ExternalLink size={14}/></a>
}
export function Details({r,history,token,tracked}:{r:Row;history:()=>void;token:string;tracked:(next:Row)=>void}){
  const [checking,setChecking]=useState(false),[note,setNote]=useState('')
  async function check(){
    setChecking(true);setNote('')
    try {
      const hit=await api<Pick<Row,'id'|'ttn'|'carrier'|'pickup'|'carrierAt'>>('track',{token,id:r.id})
      if(hit.id!==r.id || hit.ttn!==r.ttn)throw new Error('changed')
      tracked({...r,...hit,trackingMiss:false,pickupSince:hit.pickup?r.pickupSince:undefined})
      setNote('Статус отримано від Нової пошти.')
    }catch{setNote('Нова пошта не підтвердила статус. Оновіть картку й спробуйте ще раз.')}
    finally{setChecking(false)}
  }
  return <>
    <div className="profile"><i className="avatar">{initials(r.name)}</i><h2>{r.name||'Без імені'}</h2>
      {r.phone && <CopyText value={r.phone}/>}<small>{r.site?'Сайт':r.handle||'Instagram'}</small>
      {r.phone && <button className="link" onClick={history}>Історія клієнта →</button>}
    </div>
    {r.warning && <div className="alert">{r.warning}</div>}
    <section><small>{date(r.created,true)} · {r.number && '№ '+r.number+' · '}{r.id}</small>
      <p>{r.items||'Без опису'}</p>{r.color && <small>Колір: {r.color}</small>}
      <div className="row spread"><b>Разом</b><strong>{money(r.total)}</strong></div>
    </section>
    <section><h3>Доставка · {states[status(r)]}</h3>
      <p>{[r.city,r.branch].filter(Boolean).join(', ')}</p>
      {r.ttn ? <CopyText value={r.ttn}/> : 'ТТН не вказана'}
      {r.label&&<p>Передано в Нову пошту: <b>{r.label}</b></p>}
      {r.carrier==='deleted'&&<small>Нова пошта підтвердила видалення накладної. Картка замовлення збережена.</small>}
      {r.carrier==='not_found'&&<small>Нова пошта не знайшла цей номер. Це не підтвердження видалення.</small>}
      {r.ttn&&<small>Нова пошта · {r.carrierAt?date(r.carrierAt,true)+' за Києвом':'немає часу підтвердження'}</small>}
      {r.trackingMiss&&<small>Не вдалося оновити статус цієї ТТН.</small>}
      {!demo && !r.cancelled && r.ttn && <button className="link" disabled={checking} onClick={check}>
        {checking?'Перевіряю…':'Перевірити в Новій пошті'}</button>}
      {note&&<small role="status">{note}</small>}
    </section>
    <Card className="payments">
      {r.site ? <div>Оплата сайту · {payments[r.payment]||'Не підтверджено'}</div>:<>
        <div className="row spread">Аванс у картці <b>{money(r.advance)}</b></div>
        {r.advance>0 && <small>Чек авансу · <Receipt id={r.first}/></small>}
        <div className="row spread">Післяплата <b>{money(r.cod)}</b></div>
        {r.cod>0 && <><small>Проєкт Checkbox · {projects[r.project]||'Немає даних'}</small>
          <small>Фінальний чек · <Receipt id={r.final}/></small></>}
      </>}
    </Card>
    <small>Планова перевірка: {date(r.checked,true)} · Київ</small>
    <Operations r={r} token={token}/>
  </>
}
