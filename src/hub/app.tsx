import { useState, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { KeyRound, ArrowRight, ShieldCheck } from 'lucide-react'
import { Input } from './Shell'
import { api, demo, type Session } from './data'
import { Dashboard } from './Dashboard'
import './hub.css'

declare global {
  interface Window {Telegram?:{WebApp?:{initData:string; ready:()=>void; expand:()=>void}}}
}
const tg=window.Telegram?.WebApp
const init=tg?.initData
const sample={token:'',expires:0}
function App(){
  const [user,setUser]=useState<Session|null>(demo?sample:null)
  const [code,setCode]=useState('')
  const [loading,setLoading]=useState(!!init && !demo)
  const [message,setMessage]=useState('')
  const logout=(reason='')=>{setUser(null);setMessage(reason)}
  useEffect(()=>{
    if(!init || demo) return
    tg?.ready()
    tg?.expand()
    api<Session>('login',{init}).then(setUser).catch(()=>setMessage('Доступ не підтверджено. Відкрийте /hub у приватному чаті бота ще раз.')).finally(()=>setLoading(false))
  },[])
  useEffect(()=>{
    if(!user || demo) return
    const timeout=setTimeout(()=>logout('Сесія завершилась. Увійдіть знову.'),user.expires-Date.now())
    return ()=>clearTimeout(timeout)
  },[user])
  async function login(){
    setLoading(true)
    try { setUser(await api<Session>('redeem',{code:code.trim()}));setMessage('') }
    catch { setMessage('Не вдалося увійти. Перевірте з’єднання або отримайте новий код.') }
    finally { setCode('');setLoading(false) }
  }
  if(user) return <Dashboard token={user.token} telegram={!!init&&!demo} logout={logout}/>
  return <main className="guest">
    <article>
      <div className="brand"><img src="/hub.svg" width="48" alt=""/>MIVA <span>HUB</span></div>
      <h1>Кабінет команди</h1>
      {loading?<p>Перевіряємо доступ…</p>:<>
        <p>У приватному чаті з ботом надішліть <b>/hub</b> і натисніть «Відкрити MIVA Hub».</p>
        {message && <div className="alert">{message}</div>}
        {!init && <form onSubmit={e=>{e.preventDefault();void login()}}>
          <label htmlFor="access">Вхід із браузера</label>
          <small>У кабінеті в Telegram виберіть «ПК» або «Підключити браузер» і вставте одноразовий код.</small>
          <div className="row"><Input id="access" type="password" autoComplete="off" placeholder="Одноразовий код" value={code}
            onChange={e=>setCode(e.target.value)} required/>
          <button disabled={!code.trim()} className="primary" aria-label="Увійти"><ArrowRight size={19}/></button></div>
        </form>}
        <a className="link" href="/hub/?demo=1"><KeyRound size={16}/> Переглянути демо без входу →</a>
      </>}
      <small className="row"><ShieldCheck size={16}/>Лише перегляд · приватний доступ</small>
    </article>
  </main>
}
createRoot(document.getElementById('root')!).render(<App/>)
