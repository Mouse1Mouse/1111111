import { useState,useEffect } from 'react'
import { ArrowUpRight, CreditCard, PackageCheck, AlertCircle } from 'lucide-react'
import { api, money, total, status, demo, type Row } from './data'
import { Card } from './Shell'
import { CopyText } from './Orders'
import { Sales, type SalesData } from './Sales'

type LedgerData={
  revenue:number;profit:number|null;delivered:number;refused:number;returns:number
  fabric:number;sewing:number;ads:number;packaging:number;extra:number
  skipped:string[];missing:number;warnings:string[]
  sales?:SalesData
  setCosts?:{metrePrice:number;items:{name:string;metres:number;fabric:number;sewing:number}[]
    included?:{nonFabric:number;components:{name:string;amount:number}[];listed:number;difference:number}}|null
  products:{name:string;sku:string;qty:number;cost:number|null;revenue:number}[]
}
export const pending=(r:Row)=>!r.site && r.cod>0 && !!r.ttn && !r.final && !r.received && !r.refused &&
  !r.returned && !['done','cancelled','returned','conflict','error'].includes(r.project) && [1,2,8].includes(status(r))
export function Morning({rows,issues,go}:{rows:Row[];issues:number;go:(p:number,s?:number)=>void}){
  const due=rows.filter(pending),received=rows.filter(r=>status(r)===3)
  return <Card className="morning">
    <button onClick={()=>go(1,-2)}><CreditCard/><span>Очікуємо післяплату<strong>{money(total(due,'cod'))}</strong><small>{due.length} ТТН · за період</small></span><ArrowUpRight/></button>
    <button onClick={()=>go(1,3)}><PackageCheck/><span>Видано товару<strong>{money(total(received))}</strong><small>Із замовлень періоду</small></span><ArrowUpRight/></button>
    <button onClick={()=>go(4)}><AlertCircle/><span>Потребують уваги<strong>{issues}</strong><small>У завантажених картках · контроль за 30 днів →</small></span><ArrowUpRight/></button>
  </Card>
}

function example(rows:Row[],days:number):LedgerData{
  const sold=rows.filter(r=>status(r)===3),qty=sold.length
  const demoFabric=new Map([[1650,45000],[1750,53500],[1800,57000],[1850,59500],[1950,73000]])
  const fabricCost=(items:Row[])=>items.reduce((sum,r)=>sum+demoFabric.get(r.total)!,0)
  const sales=Math.round(total(sold)*100),fabric=fabricCost(sold),sewing=qty*55000
  const summarize=(key:(r:Row)=>string)=>[...new Set(sold.map(key))].map(name=>{
    const items=sold.filter(r=>key(r)===name)
    return {name,qty:items.length,revenue:Math.round(total(items)*100),cost:fabricCost(items)+items.length*55000}
  })
  const ads=days*35000,packaging=0,extra=days*1500
  return {delivered:qty,refused:rows.filter(r=>r.carrier==='refused').length,returns:rows.filter(r=>status(r)===6).length,
    revenue:sales,profit:sales-fabric-sewing-ads-packaging-extra,fabric,sewing,ads,packaging,extra,
    sales:{colors:summarize(r=>r.color),sizes:summarize(r=>r.items.split(' · ')[1]),unresolved:0,inferred:0},
    skipped:[],missing:0,warnings:[],products:qty?[{sku:'DEMO',name:'Постільні комплекти',qty,revenue:sales,cost:fabric+sewing}]:[]}
}

const show=(n:number|null)=>n===null?'—':money(n/100)
export function Ledger({days,token,rows}:{days:number;token:string;rows:Row[]}){
  const [data,setData]=useState<LedgerData|null>(null),[error,setError]=useState(false)
  useEffect(()=>{
    if(demo)return
    let live=true
    setError(false);setData(null)
    api<LedgerData>('ledger',{token,days}).then(d=>{if(live)setData(d)}).catch(()=>{if(live)setError(true)})
    return ()=>{live=false}
  },[days,token])
  const info=demo?example(rows,days):data
  if(!info)return <Card className="report">{error?'Не вдалося завантажити витрати й видачі. Оновіть дані.':'Рахую видачі та витрати…'}</Card>
  const included=info.setCosts?.included
  return <>
    <Card className="report ledger">
      <div className="row spread"><h2>За датою видачі</h2><small>Видано: {info.delivered} · Відмови: {info.refused} · Повернення: {info.returns}</small></div>
      <div className="balance">
        <div><small>Вартість виданого товару</small><strong>{show(info.revenue)}</strong></div>
        <div><small>Результат за внесеними витратами</small><strong>{show(info.profit)}</strong></div>
      </div>
      <div className="costs">{(['fabric','sewing','ads','packaging','extra'] as const).map((key,i)=>
        <div key={key}><small>{['Тканина','Решта собівартості','Реклама','Додаткове пакування','Інші додаткові'][i]}</small>
          <b>{show((i<2?info.missing:info.skipped.length)?null:info[key])}</b></div>)}</div>
      <div className="row spread fact"><b>Повна собівартість виданого товару</b><strong>{show(info.missing?null:info.fabric+info.sewing)}</strong></div>
      {!!info.packaging&&<small>Окремо віднято додаткове пакування. Перевірте, чи не внесли звичайне пакування повторно.</small>}
      {info.warnings.length>0&&<div className="alert"><b>Результат не пораховано</b>
        {info.warnings.map(x=><div key={x}>{x}</div>)}</div>}
      <small>За першою підтвердженою видачею в боті, незалежно від дати замовлення. Не банківська виписка. Відмови та повернення можуть стосуватися однієї ТТН.</small>
      {info.setCosts&&<details>
        <summary>Собівартість комплектів</summary>
        <p>Тканина — {show(info.setCosts.metrePrice)} за погонний метр. Для нових замовлень діють затверджені суми за комплект.</p>
        {info.setCosts.items.map(i=><div key={i.name} className="row spread fact">
          <div>{i.name} · {i.metres.toLocaleString('uk-UA')} м<small>Тканина {show(i.fabric)} + решта витрат {show(i.sewing)}</small></div>
          <b>{show(i.fabric+i.sewing)}</b>
        </div>)}
        {included&&<details>
          <summary>Що входить у стандартні {show(included.nonFabric)} без тканини</summary>
          {included.components.map(c=><div key={c.name} className="row spread fact"><span>{c.name}</span><b>{show(c.amount)}</b></div>)}
          <small>Разом за переліком: {show(included.listed)}. Різниця до погодженої суми: {show(included.difference)}. Усе це вже включено в собівартість.</small>
        </details>}
      </details>}
      <details>
        <summary>Витрати й собівартість · як заповнити</summary>
        <p>У приватному чаті бота надішліть <b>/costs</b>. Вкажіть фактичні суми у гривнях. Повторна команда за ту саму дату замінює попередні дані.</p>
        <small>За день: /expenses реклама додаткове_пакування інші_додаткові РРРР-ММ-ДД</small>
        <small>Звичайне пакування й матеріали вже у собівартості. Якщо витратили лише 300 грн на рекламу: /expenses 300 0 0.</small>
        <small>За одиницю: /cost артикул тканина решта_витрат РРРР-ММ-ДД. Діє від зазначеної дати створення замовлення.</small>
        {!!info.skipped.length&&<p>Дні без витрат: {info.skipped.join(', ')}</p>}
      </details>
    </Card>
    {info.sales&&<Sales sales={info.sales}/>}
    {info.products.length>0&&<Card className="report ledger">
      <h2>Видані товари</h2>
      <small>Різниця між сумою продажу і собівартістю, до реклами й інших витрат.</small>
      {info.products.map(p=><div className="row spread fact" key={p.sku}>
        <div>{p.name} × {p.qty}<small><CopyText value={p.sku}/></small></div>
        <div><b>{show(p.revenue)}</b><small>Різниця: {show(p.cost===null?null:p.revenue-p.cost)}</small></div>
      </div>)}
    </Card>}
    <h2>За датою створення</h2>
  </>
}
