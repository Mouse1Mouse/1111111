import { useState } from 'react'
import { Card } from './Shell'
import { money } from './data'

type Group={name:string;qty:number;revenue:number;cost:number|null}
export type SalesData={colors:Group[];sizes:Group[];unresolved:number;inferred:number}
const margin=(row:Group)=>row.cost===null?null:row.revenue-row.cost
const format=(v:number|null)=>v===null?'—':money(v/100)
const sortBy=['Кількість','Виручка','Заробіток']

export function Sales({sales}:{sales:SalesData}){
  const [dimension,choose]=useState<'colors'|'sizes'>('colors')
  const [sort,setSort]=useState(0),[expanded,expand]=useState(false)
  const value=(r:Group)=>sort===0?r.qty:sort===1?r.revenue:margin(r)??-Infinity
  const groups=[...sales[dimension]].sort((a,b)=>value(b)-value(a)||b.qty-a.qty||a.name.localeCompare(b.name,'uk'))
  const qty=groups.reduce((a,r)=>a+r.qty,0)
  const peak=Math.max(1,...groups.map(g=>Math.abs(value(g))).filter(Number.isFinite))
  return <Card className="report ledger sales">
    <div className="row spread"><h2>Продажі комплектів</h2><b>{qty} шт.</b></div>
    <div className="row spread">
      <div className="period">
        {(['colors','sizes'] as const).map(d=><button key={d} aria-pressed={dimension===d}
          onClick={()=>{choose(d);expand(false)}}>{d==='colors'?'Кольори':'Розміри'}</button>)}
      </div>
      <label className="row"><small>Сортувати за</small>
        <select aria-label="Сортування продажів" value={sort} onChange={e=>setSort(Number(e.target.value))}>
          {sortBy.map((name,i)=><option key={name} value={i}>{name}</option>)}
        </select>
      </label>
    </div>
    {!qty&&<small>За цей період немає підтверджених видач із визначеним комплектом.</small>}
    {groups.slice(0,expanded?undefined:5).map(g=>{
      const m=margin(g),v=value(g)
      return <div key={g.name} className="sale">
        <div className="row spread"><b>{g.name}</b><b>{g.qty} шт. · {Math.round(100*g.qty/qty)}%</b></div>
        <div className="meter" aria-hidden="true"><div className={v<0?'negative':''}
          style={{width:(Number.isFinite(v)?100*Math.abs(v)/peak:0)+'%'}}/></div>
        <div className="row spread"><small>Виручка {format(g.revenue)}</small>
          <strong>{m===null?'Бракує собівартості':'Заробіток '+format(m)}</strong></div>
        <small>Собівартість {format(g.cost)}{m!==null&&g.revenue>0?' · Маржа '+(m/g.revenue*100).toFixed(1).replace('.',',')+'%':''}</small>
      </div>
    })}
    {groups.length>5&&<button className="link" onClick={()=>expand(!expanded)}>{expanded?'Згорнути':'Показати всі · '+groups.length}</button>}
    <small>Частка за кількістю виданих комплектів. Заробіток — виручка мінус собівартість, до реклами, додаткових витрат і повернень. Доплати й окремі товари сюди не входять.</small>
    {!!sales.inferred&&<small>Визначено за описом і сумою картки: {sales.inferred} замовлень.</small>}
    {!!sales.unresolved&&<small>Не включено до розподілу через невизначений склад або суму: {sales.unresolved}.</small>}
  </Card>
}
