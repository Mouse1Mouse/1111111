import { useState,useEffect } from 'react'
import { Printer, Pencil } from 'lucide-react'
import { api, date, demo, type Row } from './data'
import { CopyText } from './Orders'

export const printable=(row:Row)=>!!row.ttn&&!row.site&&!row.cancelled&&row.carrier!=='deleted'
export function Print({token,rows}:{token:string;rows:Row[]}){
  const [pending,setPending]=useState(false),[error,setError]=useState('')
  const [format,setFormat]=useState('zebra'),[url,setUrl]=useState('')
  const key=rows.map(r=>r.id+r.ttn).join(':')+format
  const [ready,setReady]=useState('')
  useEffect(()=>()=>{if(url)URL.revokeObjectURL(url)},[url])
  async function prepare(){
    setError('');setUrl('')
    if(demo){setError('Демо: доступні лише реальні етикетки в робочому кабінеті.');return}
    setPending(true)
    try{
      const items=rows.map(({id,ttn})=>({id,ttn}))
      const result=await api<{file:string}>('print',{token,format,items})
      const bytes=Uint8Array.from(atob(result.file),c=>c.charCodeAt(0))
      setUrl(URL.createObjectURL(new Blob([bytes],{type:'application/pdf'})))
      setReady(key)
    }catch{setError('Не вдалося підготувати весь PDF. Оновіть картки та перевірте ТТН і формат.')}
    finally{setPending(false)}
  }
  return <div className="print">
    <div className="row spread">
      <select aria-label="Розмір етикеток" value={format} disabled={pending} onChange={e=>setFormat(e.target.value)}>
        <option value="zebra">100 × 100</option><option value="a4">А4</option>
      </select>
      <button className="primary" disabled={!rows.length||pending} onClick={prepare}>
        <Printer size={16}/> {pending?'Готую…':'Підготувати PDF · '+rows.length}</button>
    </div>
    {error&&<small role="alert">{error}</small>}
    {url&&key===ready&&<div className="row spread"><a href={url} target="_blank" rel="noreferrer">Відкрити PDF ↗</a>
      <a href={url} download={'MIVA-'+format+'-'+rows.length+'.pdf'}>Завантажити</a></div>}
  </div>
}

function Edit({token,row}:{token:string;row:Row}){
  const [url,setUrl]=useState(''),[note,setNote]=useState('')
  async function prepare(){
    if(demo){setNote('У демо редагування вимкнене.');return}
    setNote('Перевіряю картку…')
    try{
      const {bot}=await api<{bot:string}>('editor',{token,id:row.id})
      setUrl('https://t.me/'+bot+'?start=draft_'+row.id)
      setNote('Натисніть «Старт», потім «Редагувати замовлення» в боті. Після змін оновіть кабінет.')
    }catch{setNote('Перевірте актуальний стан картки в боті.')}
  }
  return <section>
    {url?<a href={url} target="_blank" rel="noreferrer">Відкрити картку в Telegram ↗</a>:
      <button className="link" onClick={prepare}><Pencil size={15}/> Редагувати через бота</button>}
    {note&&<small>{note}</small>}
    {!demo&&note&&<CopyText value={'/order '+row.id}/>}
  </section>
}

export function Operations({token,r}:{token:string;r:Row}){
  const facts=[
    [r.created,'Замовлення створено'],[r.updated!==r.created?r.updated:null,'Остання зміна картки'],
    [r.issued,'ТТН створено'],[r.shipped,'Перший рух посилки'],[r.pickupSince,'На пошті'],
    [r.received,'Підтверджено видачу'],[r.refused,'Відмова'],[r.returned,'Повернення'],
    [r.cancelledAt,'Скасовано']
  ].filter(([d])=>!!d).sort(([a],[b])=>String(a).localeCompare(String(b)))
  return <>
    {r.editable&&<Edit token={token} row={r}/>}
    {printable(r)&&<section><h3>Етикетка Нової пошти</h3><Print token={token} rows={[r]}/></section>}
    <section><h3>Історія замовлення</h3>
      {facts.map(([d,label])=><div key={label} className="row spread fact"><span>{label}</span>
        <small>{d?.length===10?d.split('-').reverse().join('.'):date(d!,true)}</small></div>)}
      <small>Доставка — за моментом першого підтвердження в боті.</small>
    </section>
  </>
}
