import { useEffect, useState } from 'react'
import { LayoutDashboard, ShoppingBag, UsersRound, BarChart3, ShieldAlert,
  Search, RefreshCw, LogOut, Monitor, Moon, Sun, ArrowRight, Loader2, CalendarDays } from 'lucide-react'
import { Header, Main, Input, Card } from './Shell'
import { Overview } from './Overview'
import { Details, Modal, List, CopyText } from './Orders'
import { api, cards, customer, date, day, demo, matches, money, shift, snapshot, status, states, total, type Row, type Snapshot } from './data'

const pages=['Огляд','Замовлення','Клієнти','Фінанси','Контроль']
const icons=[LayoutDashboard,ShoppingBag,UsersRound,BarChart3,ShieldAlert]
type Props={token:string;telegram:boolean;logout:(reason?:string)=>void}
type Dialog={kind:'card'|'history';row:Row}|{kind:'pair'}
export function Dashboard({token,telegram,logout}:Props){
  const [page,setPage]=useState(0),[days,setDays]=useState(7),[refresh,setRefresh]=useState(0)
  const [query,setQuery]=useState(''),[filter,setFilter]=useState(-1),[source,setSource]=useState('all')
  const [dark,setDark]=useState(false),[modal,setModal]=useState<Dialog|null>(null)
  const [data,setData]=useState<Snapshot|null>(null),[error,setError]=useState('')
  const [busy,setBusy]=useState(true)
  const windowSize=days===30?30:7
  useEffect(()=>{
    let live=true
    setBusy(true);setError('');setData(null)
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
    setPage(p);setFilter(s);setSource('all');setQuery('');window.scrollTo(0,0)
  }
  const today=data?.today||day(),start=shift(today,1-days)
  const issues=data?.rows.filter(r=>r.warning)||[]
  const rows=(page===4 ? issues : data?.rows.filter(r=>r.day>=start && r.day<=today)||[])
  const filtered=rows.filter(r=>matches(r,query) && (filter<0||filter===status(r)) &&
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
            <small>{demo?'Вигадані дані · ':''}{page===4?'Усі поточні зауваження':date(start)+' — '+date(today)} · Київ</small>
          </div>
          {page!==4&&<div className="period">{[1,7,30].map((n,i)=><button key={n} aria-pressed={days===n} onClick={()=>setDays(n)}>
            {['Сьогодні','7 днів','30 днів'][i]}</button>)}</div>}
        </div>
        {busy?<Card><div className="empty"><Loader2 className="spin"/>Завантажую картки…</div></Card>:
        error?<div className="alert">{error} <button className="link" onClick={()=>setRefresh(x=>x+1)}>Повторити</button></div>:data&&<>
          {data.missing>0 && <div className="alert">Не вдалося прочитати карток: {data.missing}. Суми неповні.</div>}
          {(data.health||stale) && <div className="alert">{data.health} {stale?'Немає свіжої перевірки статусів доставки.':''}</div>}
          {page===0 && <Overview days={days} today={today} rows={rows} choose={s=>go(1,s)}/>}
          {page===3 ? <Finance rows={rows} token={token} today={today}/>:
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
                  <option value={-1}>Усі стани</option>{states.map((s,i)=><option key={s} value={i}>{s}</option>)}
                </select>
              </div>}
            </div>
            {page===4 && !issues.length?<div className="empty">У доступних картках немає зауважень.</div>:
            <List rows={page===0?filtered.slice(0,5):filtered} clients={page===2?clients:undefined} issues={page===4}
              open={r=>page===2?setModal({kind:'history',row:r}):open(r)}/>}
          </Card>}
          <footer>Лише проіндексовані замовлення · Перевірка доставки: {date(data.checked,true)} · Київ</footer>
        </>}
      </Main>
    </div>
    {modal && <Modal title={modal.kind==='pair'?'Підключити браузер':modal.kind==='card'?'Картка замовлення':'Історія клієнта'} close={()=>setModal(null)}>
      {modal.kind==='card'?<Details r={modal.row} history={()=>setModal({kind:'history',row:modal.row})}/>:
        modal.kind==='history'?<History token={token} row={modal.row} rows={data?.rows||[]} open={open}/>:<Pair token={token}/>}
    </Modal>}
  </div>
}

function History({token,row,rows,open}:{token:string;row:Row;rows:Row[];open:(r:Row)=>void}){
  const [list,setList]=useState<Row[]|null>(null)
  const [error,setError]=useState(false)
  useEffect(()=>{
    if(demo||!row.phone){setList(rows.filter(r=>customer(r)===customer(row)));return}
    let live=true
    api<{ids:string[]}>('history',{token,phone:row.phone}).then(res=>cards(token,res.ids,()=>live))
      .then(items=>{if(live)setList(items)}).catch(()=>{if(live)setError(true)})
    return ()=>{live=false}
  },[token,row,rows])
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
