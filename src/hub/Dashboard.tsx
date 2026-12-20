import { useEffect, useState } from 'react'
import { LayoutDashboard, ShoppingBag, UsersRound, BarChart3, ShieldAlert,
  Search, RefreshCw, LogOut, Monitor, Moon, Sun, ArrowRight, Loader2, CalendarDays } from 'lucide-react'
import { Header, Main, Input, Card } from './Shell'
import { Overview } from './Overview'
import { checks, controlStart, review, type Check } from './control'
import { Print } from './Actions'
import { Ledger, Morning, pending } from './Ledger'
import { Details, Modal, List, CopyText } from './Orders'
import { api, cards, customer, date, day, demo, matches, money, recentShipment, shift, snapshot, status, states, total, withTracking, type Row, type Snapshot } from './data'

const pages=['Огляд','Замовлення','Клієнти','Фінанси','Контроль']
const cashText:Record<string,string>={opened:'Зміна відкрита',closed:'Зміна закрита',offline:'Каса офлайн або заблокована',
  mismatch:'Зміна не відповідає касі або даті',unchecked:'Без перевірки зміни в цьому циклі'}
const icons=[LayoutDashboard,ShoppingBag,UsersRound,BarChart3,ShieldAlert]
type Props={token:string;telegram:boolean;logout:(reason?:string)=>void}
type Dialog={kind:'card'|'history';row:Row}|{kind:'pair'}
export function Dashboard({token,telegram,logout}:Props){
  const [page,setPage]=useState(0),[days,setDays]=useState(7),[refresh,setRefresh]=useState(0)
  const [query,setQuery]=useState(''),[filter,setFilter]=useState(-1),[source,setSource]=useState('all')
  const [check,setCheck]=useState<Check|null>(null)
  const [dark,setDark]=useState(false),[modal,setModal]=useState<Dialog|null>(null)
  const [data,setData]=useState<Snapshot|null>(null),[error,setError]=useState('')
  const [busy,setBusy]=useState(true)
  const [verified,setVerified]=useState<Map<string,Row>>(new Map())
  const [all,setAll]=useState(false),[archive,setArchive]=useState<Row[]|null>(null)
  const [progress,setProgress]=useState(''),[selection,select]=useState<Row[]|undefined>()
  useEffect(()=>{
    if(!all||!data||demo)return
    let active=true
    async function load(){
      setProgress('Відкриваю архів…')
      const {ids}=await api<{ids:string[]}>('archive',{token})
      const known=new Set(data!.rows.map(r=>r.id))
      const rest=ids.filter(id=>!known.has(id))
      const result=await cards(token,rest,()=>active,(loaded,n)=>{
        setArchive([...data!.rows,...withTracking(loaded,data!.tracking)])
        setProgress('Пошук в архіві · '+n+' / '+rest.length)
      })
      if(!active)return
      setArchive([...data!.rows,...withTracking(result,data!.tracking)].sort((a,b)=>b.created.localeCompare(a.created)))
      setProgress(result.length===rest.length?'':'Не завантажено карток: '+(rest.length-result.length))
    }
    load().catch(()=>{if(active)setProgress('Архів неповний. Натисніть «Оновити дані».')})
    return ()=>{active=false}
  },[token,all,data])
  const windowSize=days===30?30:7
  useEffect(()=>{
    let live=true
    setBusy(true);setError('');setData(null)
    setArchive(null);select(undefined);setVerified(new Map())
    snapshot(token,windowSize,()=>live).then(info=>{if(live)setData(info)}).catch(e=>{
      if(!live)return
      if(e.message==='auth') logout('Сесія завершена. Відкрийте кабінет заново.')
      else setError('Не вдалося завантажити замовлення. Спробуйте оновити.')
    }).finally(()=>{if(live)setBusy(false)})
    return ()=>{live=false}
  },[token,windowSize,refresh,logout])
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if((e.metaKey||e.ctrlKey) && e.key.toLowerCase()==='k' && !modal){
        e.preventDefault();document.getElementById('search')?.focus()
      }
    }
    window.addEventListener('keydown',key)
    return ()=>window.removeEventListener('keydown',key)
  },[modal])
  function go(p:number,s=-1){
    setAll(false);select(undefined)
    setPage(p);setCheck(null);setFilter(s);setSource('all');setQuery('');window.scrollTo(0,0)
  }
  const today=data?.today||day(),start=shift(today,1-days)
  function latest(row:Row){
    const hit=verified.get(row.id)
    return hit && hit.ttn===row.ttn && !row.cancelled ? hit : row
  }
  function tracked(next:Row){
    setVerified(v=>new Map(v).set(next.id,{...next,warning:''}))
    setModal(m=>m?.kind==='card'&&m.row.id===next.id&&m.row.ttn===next.ttn?{kind:'card',row:next}:m)
  }
  const inspect=(rows:Row[])=>review(rows.map(latest),Date.now(),demo)
  const liveRows=inspect(data?.rows||[])
  const issues=liveRows.filter(r=>r.checks.length)
  const visibleIssues=check?issues.filter(r=>r.checks.includes(check)):issues
  const currentCard=(r:Row)=>liveRows.find(x=>x.id===r.id&&x.ttn===r.ttn)??inspect([r])[0]
  const deliveryView=page===1 && !all && (filter===2||filter===8)
  const shipping:Row[]=liveRows.filter(r=>recentShipment(r,today))
  for(const r of verified.values()){
    if(r.carrier==='transit' && !liveRows.some(x=>x.id===r.id) && recentShipment(r,today))shipping.push(r)
  }
  const searchTtn=page===1 && !all && filter<0 && /^\d{4,14}$/.test(query.trim())
  const rows=page===4 ? visibleIssues : all ? (archive?inspect(archive):liveRows) : deliveryView ? shipping :
    liveRows.filter(r=>(r.day>=start && r.day<=today) || (searchTtn && r.ttn.includes(query.trim())))
  const filtered=rows.filter(r=>matches(r,query) && (filter===-2 ? pending(r) : filter<0||filter===status(r)) &&
    (source==='all'||r.site===(source==='site')))
  const clients=new Map<string,Row[]>()
  for(const r of filtered){
    const c=customer(r)
    if(!clients.has(c))clients.set(c,[])
    clients.get(c)!.push(r)
  }
  const open=(row:Row)=>setModal({kind:'card',row})
  const stale=!data?.checked || Date.now()-Date.parse(data.checked)>3600000
  return <div className={dark?'app dark':'app'}>
    <aside>
      <div className="brand"><img src="/hub.svg" width="42" alt=""/>MIVA <span>HUB</span></div>
      <nav>{pages.map((p,i)=>{
        const Icon=icons[i]
        return <button key={p} aria-current={page===i?'page':undefined} onClick={()=>go(i)}>
          <Icon size={20}/>{p}{i===4&&issues.length>0&&<b>{issues.length}</b>}</button>
      })}</nav>
      <div className="sidefoot">
        <small>РОБОЧИЙ ПРОСТІР</small>
        <div className="row"><i className="avatar">М</i><div><b>MIVA</b><small>{demo?'Демо-режим':'Лише перегляд'}</small></div></div>
        <button onClick={()=>demo?location.assign('/hub/'):logout()}><LogOut size={18}/>{demo?'До входу':'Вийти'}</button>
      </div>
    </aside>

    <div className="workspace">
      <Header fixed>
        <img className="mobile" src="/hub.svg" width="36" alt="MIVA"/>
        <label className="search row"><Search size={19}/>
          <Input id="search" type="search" autoComplete="off" placeholder="Ім’я, телефон, ТТН, колір…" value={query} aria-label="Пошук замовлень"
            onChange={e=>{if(page===0||page===3) go(1); setQuery(e.target.value)}}/>
          <kbd>Ctrl K</kbd>
        </label>
        <div className="row tools">
          {demo && <span className="demo">Демо</span>}
          {telegram && <button className="icon" aria-label="Підключити браузер" title="Підключити браузер" onClick={()=>setModal({kind:'pair'})}>
            <Monitor size={18}/><span>Підключити браузер</span><b className="mobile">ПК</b></button>}
          <button className="icon" disabled={busy} aria-label="Оновити дані" onClick={()=>setRefresh(x=>x+1)}><RefreshCw size={17} className={busy?'spin':''}/></button>
          <button className="icon" aria-label="Змінити тему" onClick={()=>setDark(!dark)}>{dark?<Sun size={18}/>:<Moon size={18}/>}</button>
          <button className="icon mobile" aria-label="Вийти" onClick={()=>demo?location.assign('/hub/'):logout()}><LogOut size={17}/></button>
        </div>
      </Header>
      <Main>
        <div className="title row spread">
          <div><h1>{page===0?'Огляд замовлень':pages[page]}</h1>
            <small>{demo?'Вигадані дані · ':''}{page===4?(demo?'Контроль відправлень':'ТТН від '+new Date(controlStart).toLocaleString('uk-UA',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Kyiv'})):all?'Уся історія':deliveryView?'Відправлення за 30 днів':date(start)+' — '+date(today)} · Київ</small>
          </div>
          {page!==4&&!deliveryView&&<div className="period">{[1,7,30].map((n,i)=><button key={n} aria-pressed={!all&&days===n}
            onClick={()=>{setDays(n);setAll(false);select(undefined)}}>
            {['Сьогодні','7 днів','30 днів'][i]}</button>)}
            {(page===1||page===2)&&<button aria-pressed={all} onClick={()=>{setAll(true);select(undefined)}}>Архів</button>}
          </div>}
        </div>
        {busy?<Card><div className="empty"><Loader2 className="spin"/>Завантажую картки…</div></Card>:
        error?<div className="alert">{error} <button className="link" onClick={()=>setRefresh(x=>x+1)}>Повторити</button></div>:data&&<>
          {data.missing>0 && <div className="alert">Не вдалося прочитати карток: {data.missing}. Суми неповні.</div>}
          {data.tracking?.missing ? <div className="alert">Нова пошта не підтвердила статус для {data.tracking.missing} ТТН. Показано останні відомі дані. Спробуйте оновити.</div>:null}
          {(page===0||page===1)&&<div className="card routes">
            <div><b>Доставка зараз</b><small>ТТН за 30 днів · окремо від дати замовлення</small></div>
            {[2,8].map(s=>{
              const count=shipping.filter(r=>status(r)===s).length
              return <button key={s} aria-pressed={deliveryView&&filter===s} onClick={()=>go(1,deliveryView&&filter===s?-1:s)}>
                {states[s]} <strong>{!count && (data.tracking?.missing||data.missing)?'—':count}</strong>
              </button>
            })}
          </div>}
          {(data.health||stale) && <div className="alert">{data.health} {stale?'Немає свіжої планової перевірки бота.':''}</div>}
          {all&&progress&&<small role="status">{progress}</small>}
          {page===4&&<><Card className="report row spread"><div><h2>Каса Checkbox</h2>
            <small>Остання перевірка · {date(data.checked,true)} · Київ</small></div>
            <b>{demo?'Зміна відкрита · демо':stale?'Дані застаріли':cashText[data.cash||'']||'Стан не підтверджено'}</b>
            <small>Поточний стан у боті: /cash</small></Card>
            <div className="issue-tabs">
              <button aria-pressed={!check} onClick={()=>setCheck(null)}>Усі · {issues.length}</button>
              {(Object.keys(checks) as Check[]).map(k=>{
                const count=issues.filter(r=>r.checks.includes(k)).length
                return count||check===k?<button key={k} aria-pressed={check===k} onClick={()=>setCheck(k)}>{checks[k]} · {count}</button>:null
              })}
            </div>
            {check==='duplicate'&&<small>Одна ТТН або той самий телефон, сума й колір чи опис за 30 хв. Картки не об’єднано.</small>}
          </>}
          {page===0 && <><Morning rows={rows} issues={issues.length} go={go}/>
            <Overview days={days} today={today} rows={rows} choose={s=>go(1,s)}/></>}
          {page===3 ? <><Ledger days={days} token={token} rows={rows}/><Finance rows={rows} token={token} today={today}/></>:
          <Card className="list">
            <div className="row spread listtop">
              <h2>{['Останні замовлення','Усі замовлення','Клієнти за період','', 'Потребують уваги'][page]}
                {page!==0 && <small>{page===2?clients.size:filtered.length}</small>}</h2>
              {page===0 ? <button className="link" onClick={()=>go(1)}>Усі замовлення <ArrowRight size={16}/></button>:
              <div className="row">
                <select aria-label="Джерело" value={source} onChange={e=>setSource(e.target.value)}>
                  <option value="all">Усі канали</option><option value="ig">Instagram</option><option value="site">Сайт</option>
                </select>
                <select aria-label="Стан" value={filter} onChange={e=>setFilter(Number(e.target.value))}>
                  <option value={-1}>Усі стани</option><option value={-2}>Очікуємо післяплату</option>{states.map((s,i)=><option key={s} value={i}>{s}</option>)}
                </select>
              </div>}
            </div>
            {page===1 && <div className="bulk row spread">
              <button className="link" onClick={()=>select(selection?undefined:[])}>{selection?'Скасувати вибір':'Друк ТТН'}</button>
              {selection?<><small>Виберіть до 6 карток із ТТН</small><Print token={token} rows={selection}/></>:
              !all&&<button className="link" onClick={()=>setAll(true)}>Шукати за весь час →</button>}
            </div>}
            {page===4 && !issues.length?<div className="empty">Для нових ТТН у завантажених картках немає зауважень. Старі замовлення доступні в архіві.</div>:
            <List rows={page===0?filtered.slice(0,5):filtered} clients={page===2?clients:undefined} issues={page===4}
              selection={selection} open={r=>selection?select(selection.some(x=>x.id===r.id)?selection.filter(x=>x.id!==r.id):[...selection,r]):
                page===2?setModal({kind:'history',row:r}):open(r)}/>}
          </Card>}
          <footer>Лише проіндексовані замовлення · Оновлення ТТН: {date(data.tracking?.asOf||data.checked,true)} · Київ</footer>
        </>}
      </Main>
    </div>
    {modal && <Modal title={modal.kind==='pair'?'Підключити браузер':modal.kind==='card'?'Картка замовлення':'Історія клієнта'} close={()=>setModal(null)}>
      {modal.kind==='card'?<Details r={rows.find(r=>r.id===modal.row.id&&r.ttn===modal.row.ttn)??currentCard(modal.row)}
        token={token} tracked={tracked} history={()=>setModal({kind:'history',row:modal.row})}/>:
        modal.kind==='history'?<History token={token} row={modal.row} rows={data?.rows||[]} tracking={data?.tracking} open={open}/>:<Pair token={token}/>}
    </Modal>}
  </div>
}

function History({token,row,rows,open,tracking}:{token:string;row:Row;rows:Row[];tracking?:Snapshot['tracking'];open:(r:Row)=>void}){
  const [list,setList]=useState<Row[]|null>(null)
  const [error,setError]=useState(false)
  useEffect(()=>{
    if(demo||!row.phone){setList(rows.filter(r=>customer(r)===customer(row)));return}
    let live=true
    api<{ids:string[]}>('history',{token,phone:row.phone}).then(res=>cards(token,res.ids,()=>live))
      .then(items=>{if(live)setList(withTracking(items,tracking))}).catch(()=>{if(live)setError(true)})
    return ()=>{live=false}
  },[token,row,rows,tracking])
  return <section><h2>{row.name}</h2><small>За номером телефону · усі доступні дати</small>
    {error?'Історія недоступна':!list?'Завантажую…':!list.length?'Немає записів':list.map(r=>
      <button key={r.id} className="history" onClick={()=>open(r)}>
        <span className="row spread">{date(r.created,true)} <b>{money(r.total)}</b></span>
        {r.items}<small>{states[status(r)]} · {r.ttn||r.id}</small>
      </button>)}
  </section>
}

function Pair({token}:{token:string}){
  const [code,setCode]=useState(''),[msg,setMsg]=useState(''),[busy,setBusy]=useState(false)
  useEffect(()=>{
    if(!code)return
    const t=setTimeout(()=>{setCode('');setMsg('Термін дії коду сплив.')},90000)
    return ()=>clearTimeout(t)
  },[code])
  return <section><p>На своєму пристрої відкрийте <b>miva.com.ua/hub/</b> і вставте код. Він діє 90 секунд, лише один раз. Не пересилайте його іншим.</p>
    {code && <CopyText value={code}/>}
    <small>{msg}</small>
    <button className="primary" disabled={busy} onClick={async()=>{
      setBusy(true);setMsg('');setCode('')
      try{setCode((await api<{code:string}>('pair',{token})).code)}
      catch{setMsg('Не вдалося отримати код. Спробуйте повторно відкрити /hub.')}
      finally{setBusy(false)}
    }}>{code?'Замінити код':'Отримати код'}</button>
    <p>Сесія діє до години або до перезавантаження сторінки.</p>
  </section>
}

function Finance({rows,token,today}:{rows:Row[];token:string;today:string}){
  const [picked,setPicked]=useState(today),[text,setText]=useState('')
  const active=rows.filter(r=>!r.cancelled),ig=active.filter(r=>!r.site)
  useEffect(()=>{
    if(!picked||demo)return
    let live=true
    setText('')
    api<{text:string}>('report',{token,day:picked}).then(r=>{if(live)setText(r.text)})
      .catch(()=>{if(live)setText('Звіт за цю дату недоступний.')})
    return ()=>{live=false}
  },[token,picked])
  return <>
    <div className="metrics">{['Сума замовлень','Аванси в картках','Післяплати в картках','Оплачені на сайті'].map((v,i)=>
      <Card className="metric" key={v}>{v}<strong>{money([total(active),total(ig,'advance'),total(ig,'cod'),
        total(active.filter(r=>r.payment==='success'))][i])}</strong></Card>)}</div>
    <small>За датою створення, без скасованих. Суми з карток не підтверджують зарахування коштів.</small>
    <Card className="report"><div className="row spread"><h2>Денний звіт</h2>
      <label className="row"><CalendarDays size={16}/><Input aria-label="Дата звіту" type="date" value={picked} max={today}
        onChange={e=>setPicked(e.target.value)}/></label></div>
      <p>{!picked?'Виберіть дату':demo?'Демо · Замовлень за день: '+rows.filter(r=>r.day===picked).length+
        '. Звіт про витрати доступний у робочому кабінеті.':text||'Завантажую…'}</p>
    </Card>
  </>
}
