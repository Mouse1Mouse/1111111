import { useState } from 'react'
import { ArrowUpRight, CheckCircle as CircleCheck, Layers3, ShoppingBag, Wallet, type LucideIcon } from 'lucide-react'
import { Card } from './Shell'
import { date, shift, states, status, money, total, type Row } from './data'

export const palette = ['#d4ae73','#9ab0a6','#52857a','#224e44','#ce775c','#a39d92','#ae7264','#9989b9','#6e91b1','#8a7870','#b78345']
type Props = {rows:Row[]; today:string; days:number; choose:(s:number)=>void}
export function Overview({rows,today,days,choose}:Props){
  const [focus,setFocus]=useState<number|null>(null)
  const active=rows.filter(r=>!r.cancelled),value=total(active)
  const counts=states.map((_,i)=>rows.filter(r=>status(r)===i).length)
  const metrics:[string,string,LucideIcon,number][]=[
    ['Сума замовлень',money(value),Wallet,-1],['Замовлень',String(active.length),ShoppingBag,-1],
    ['Середня сума',active.length?money(value/active.length):'—',Layers3,-1],['Отримано',String(counts[3]),CircleCheck,3]]
  const data=Array.from({length:days},(_,i)=>{
    const day=shift(today,i-days+1)
    return {day,value:total(active.filter(r=>r.day===day))}
  })
  const step=Math.max(1,Math.ceil(Math.max(...data.map(x=>x.value))/4000))
  const points=data.map((p,i)=>[days===1?300:10+i*580/(days-1),152-p.value*144/(step*4000)])
  const path=points.map(([x,y],i)=>{
    if(!i) return 'M'+x+' '+y
    const [px,py]=points[i-1],m=(px+x)/2
    return 'C'+m+' '+py+' '+m+' '+y+' '+x+' '+y
  }).join(' ')
  let pos=0
  const slices=counts.map((count,i)=>{
    const from=pos
    pos+=count*100/Math.max(1,rows.length)
    return palette[i]+' '+from+'% '+pos+'%'
  })
  const selected=focus!==null && data[focus]
  return <>
    <div className="metrics">{metrics.map(([label,number,Icon,s])=>
      <button key={label} className="card metric" onClick={()=>choose(s)}>
        <span className="row"><i><Icon size={18}/></i>{label}<ArrowUpRight className="push" size={16}/></span>
        <strong>{number}</strong>
      </button>)}</div>
    <div className="charts">
      <Card className="trend">
        <div className="row spread"><h2>Динаміка замовлень</h2><small>тис. ₴</small></div>
        <div className="legend"><i className="dot"/>{selected ? date(selected.day)+' · '+money(selected.value) : 'За датою створення · без скасованих'}</div>
        <div className="plot">
          <div className="axis">{[4,3,2,1,0].map(n=><span key={n}>{step*n}</span>)}</div>
          <div className="graph">
            <svg viewBox="0 0 600 160" preserveAspectRatio="none" aria-label="Суми замовлень за днями" role="img">
              <defs><linearGradient id="wash" x1="0" x2="0" y1="0" y2="1"><stop stopColor="#629d82" stopOpacity=".36"/><stop offset="1" stopColor="#629d82" stopOpacity=".02"/></linearGradient></defs>
              {[8,44,80,116,152].map(y=><path key={y} d={'M0 '+y+' H600'} stroke="var(--line)" strokeDasharray="4 4"/>)}
              {days===1 ? <rect x="260" y={points[0][1]} width="80" height={152-points[0][1]} rx="6" fill="var(--green)"/> :
                <path d={path+' L'+points[days-1][0]+' 152 L'+points[0][0]+' 152 Z'} fill="url(#wash)"/>}
              <path d={path} fill="none" stroke="var(--green)" strokeWidth="2.7" vectorEffect="non-scaling-stroke"/>
            </svg>
            {points.map(([x,y],i)=><button key={i} style={{width:100/days+'%',left:x/6+'%'}} aria-label={date(data[i].day)+' '+money(data[i].value)}
              onMouseEnter={()=>setFocus(i)} onMouseLeave={()=>setFocus(null)} onFocus={()=>setFocus(i)} onBlur={()=>setFocus(null)} onClick={()=>setFocus(i)}>
              {(days<=7 || focus===i) && <i style={{top:y/1.6+'%'}}/>}
              {(days<=7 || i%6===0 || i===days-1) && <span>{date(data[i].day)}</span>}
            </button>)}
          </div>
        </div>
      </Card>
      <Card className="distribution">
        <h2>Стан замовлень</h2>
        <div className="breakdown">
          <div className="ring" style={{background:rows.length?'conic-gradient('+slices.join(',')+')':'var(--line)'}}>
            <div><strong>{rows.length}</strong><small>усього</small></div>
          </div>
          <div className="labels">{rows.length?counts.map((count,i)=>count>0 && <button className="row" key={i} onClick={()=>choose(i)}>
            <i className="dot" style={{background:palette[i]}}/>{states[i]}<b className="push">{count}</b>
          </button>):<small>Немає даних</small>}</div>
        </div>
      </Card>
    </div>
  </>
}
