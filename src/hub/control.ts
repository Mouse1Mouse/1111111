import type { Row } from './data'

export const checks = {checkbox:'Checkbox',duplicate:'Можливі дублі',carrier:'Проблемні ТТН',pickup:'На пошті 3+ дні',card:'Дані картки',other:'Інше'}
export type Check=keyof typeof checks
export type Finding=Row & {checks:Check[]}
// One shared reset, not a sliding cutoff or a per-device dismissal.
// Only the Hub attention queue changes; history and fiscal records stay intact.
export const controlStart='2026-12-20T15:30:00+02:00'
const startMs=Date.parse(controlStart)
const clean=(v:string)=>v?.toLowerCase().replace(/[\s№#.,&/–—-]+/g,'')||''
const ref=(r:Row)=>r.ttn?'…'+r.ttn.slice(-4):r.id
const projectText:Record<string,string>={
  conflict:'Розбіжність проєкту, суми або прив’язки. Не дублюйте чек.',
  cancelled:'Проєкт скасовано. Перевірте відправлення.',
  error:'Checkbox повідомив про помилку чека.',
  returned:'Повернення в Checkbox. Перевірте оплату та аванс.',
  unverified:'Checkbox: статус фінального чека потребує звірки.'
}

// Only annotate the current view. A similar order is never proof of a duplicate.
export function review(rows:Row[],now=Date.now(),demo=false):Finding[]{
  const numbers=new Map<string,Row[]>(),customers=new Map<string,Row[]>()
  const notes=new Map<string,Map<Check,Set<string>>>()
  function add(r:Row,k:Check,text:string){
    if(!notes.has(r.id))notes.set(r.id,new Map())
    const groups=notes.get(r.id)!
    if(!groups.has(k))groups.set(k,new Set())
    groups.get(k)!.add(text)
  }
  for(const r of rows){
    if(r.cancelled)continue
    // A draft from before the reset may still receive a new waybill afterwards.
    const issued=Date.parse(r.issued||r.created)
    if(!demo&&issued<startMs)continue
    const gone=r.carrier==='deleted',missing=r.carrier==='not_found'
    if(!r.ttn)continue
    if(gone&&!r.first&&!r.final&&!r.project&&!r.smsFailed&&!r.warning)continue
    if(!r.site&&!gone&&!r.returned&&!r.received&&!r.refused&&
      !['received','refused'].includes(r.carrier)&&(r.editable||r.ttn)){
      const empty=(v:string)=>/^(?:|не вказано|[-—])$/i.test(v.trim())
      if(typeof r.city==='string'&&empty(r.city))add(r,'card','У картці немає населеного пункту.')
      if(typeof r.branch==='string'&&empty(r.branch))add(r,'card','У картці немає відділення.')
      if(r.label&&clean(r.color)&&!clean(r.label).includes(clean(r.color)))
        add(r,'card','Колір або код відтінку в картці й підписі ТТН відрізняються.')
      if([r.advance,r.cod,r.total].every(Number.isFinite)&&
        Math.round(r.advance*100)+Math.round(r.cod*100)!==Math.round(r.total*100))
        add(r,'card','Аванс і післяплата разом не збігаються із сумою картки.')
    }
    if(gone||missing||r.carrier==='unavailable'){
      add(r,'carrier',gone?'Нова пошта підтвердила видалення ТТН.':missing?
        'ТТН не знайдено. Видалення не підтверджено.':'Нова пошта не підтвердила ТТН.')
      if(gone&&(r.first||r.final||r.project==='waiting'))
        add(r,'checkbox','Для видаленої ТТН залишився чек або проєкт. Перевірте прив’язку в Checkbox.')
    }
    if(r.carrier==='refused')add(r,'carrier','Відмова від посилки. Перевірте повернення й аванс.')
    if(r.pickup&&r.carrier==='transit'&&r.pickupSince&&now-Date.parse(r.pickupSince)>=72*3600000)
      add(r,'pickup','На пошті щонайменше три доби. Перевірте, чи забрали посилку.')
    if(Object.prototype.hasOwnProperty.call(projectText,r.project))add(r,'checkbox',projectText[r.project])
    if(r.smsFailed)add(r,'checkbox','Чек є, але SMS не підтверджено.')
    if(!r.site&&r.ttn&&r.cod>0&&!r.final&&!['returned','cancelled'].includes(r.project)){
      const age=now-issued
      if(r.project==='missing'&&(r.linked||r.first)&&age>=1200000)
        add(r,'checkbox',r.first?'Аванс є, проєкт не знайдено. Не повторюйте аванс.':'Аванс і проєкт не підтверджені.')
      if(!r.project&&(r.first||r.linked)&&age>=3600000&&!gone)
        add(r,'checkbox','Статус проєкту не оновився за годину. Звірте в Checkbox, не повторюйте аванс.')
      if(r.received&&now-Date.parse(r.received)>=900000&&(r.first||r.linked||r.project==='waiting'))
        add(r,'checkbox','Посилку видано, фінальний чек не підтверджено.')
    }
    if(r.warning&&!notes.get(r.id)?.size&&r.warning!=='Нова пошта не підтвердила ТТН.')
      add(r,'other',r.warning)
    if(/^\d{14}$/.test(r.ttn)){
      const same=numbers.get(r.ttn)||[]
      same.push(r);numbers.set(r.ttn,same)
    }
    const phone=r.phone.replace(/\D/g,'').replace(/^(?:380|0)(?=\d{9}$)/,'')
    if(!/^\d{9}$/.test(phone)||!(r.total>0))continue
    const key=phone+':'+Math.round(r.total*100)
    const group=customers.get(key)||[]
    for(const prev of group){
      if((r.ttn&&prev.ttn===r.ttn)||!(Math.abs(Date.parse(prev.created)-Date.parse(r.created))<=1800000))continue
      if(!(clean(r.items)&&clean(r.items)===clean(prev.items))&&!(clean(r.color)&&clean(r.color)===clean(prev.color)))continue
      for(const [a,b] of [[r,prev],[prev,r]]){
        const replaced=a.carrier==='deleted'&&b.ttn&&['transit','prepared','received'].includes(b.carrier)
        add(a,'duplicate',replaced?'Можлива заміна: '+ref(b)+'. Перевірте історію клієнта.':
          'Схоже замовлення протягом 30 хв: '+ref(b)+(b.carrier==='deleted'?' (ТТН видалено)':'')+'.')
      }
    }
    group.push(r);customers.set(key,group)
  }
  for(const group of numbers.values())if(group.length>1)
    for(const r of group)add(r,'duplicate','Одна ТТН у кількох картках: '+group.filter(x=>x.id!==r.id).map(x=>x.id).join(', ')+'.')
  return rows.map(r=>{
    const groups=notes.get(r.id)
    return {...r,checks:groups?[...groups.keys()]:[],warning:groups?[...groups.values()].flatMap(set=>[...set]).join('\n'):''}
  })
}
