import { day, shift, type Row } from './data'

export function sample(){
  const today=day(),checked=new Date().toISOString(),rows:Row[]=[]
  const names=['Марія Коваль','Олена Кравець','Софія Бондар','Ірина Савчук','Анна Мельник','Дарина Козак','Ніна Гай','Віра Мороз','Ліля Клим','Яна Савченко','Оксана Лев','Юлія Волошка']
  const colors=['Шавлія','Пудра','Смарагд / Бордо','Графіт','Натуральний льон','Молочний','Шоколад']
  for(let d=0;d<60;d++){
    const date=shift(today,-d)
    const count=[7,12,8,5,9,4,6,8,5,3,7][d%11]
    for(let i=0;i<count;i++){
      const n=rows.length,k=(n+Math.floor(n/8))%names.length
      const site=n%5===3, color=colors[n%7], price=[1850,1650,1950,1800,1750][n%5]
      const carrier=n===2||n===23 ? 'refused' : d>4 || n===4 ? 'received' : site || n===1 ? '' :
        d>1 || n===5 ? 'transit':'prepared'
      const ttn=carrier ? 'DEMO '+(9801-n) : ''
      rows.push({id:'MIVA-DEMO-'+(4200-n),number:String(4200-n),created:date+'T'+String(18-i).padStart(2,'0')+':'+String((n*17+23)%60).padStart(2,'0')+':00Z',
        site,day:date,cancelled:false,name:names[k],phone:'+380 00 000 00 '+String(10+k),handle:site?'':'@demo_'+k,
        city:['Львів','Київ','Нетішин','Тернопіль','Одеса'][k%5],branch:'Відділення №'+(k+1),color,
        items:'Комплект постільної білизни · '+['Євро двоспальний','Півтораспальний','Сімейний','Євро','Двоспальний'][n%5]+' · '+color,
        total:price,advance:site?0:200,cod:site?0:price-200,ttn,payment:site?'success':'',carrier,
        project:!site && ttn ? carrier==='received'?'done':carrier==='refused'?'returned':'waiting':'',
        first:!site&&ttn?'demo':'',final:!site && carrier==='received'?'demo':'',checked,
        pickup:carrier==='transit'&&n%3===0,editable:!site&&!ttn,received:carrier==='received'?checked:undefined,
        warning:carrier==='refused'?'Відмова від посилки. Перевірте повернення й аванс.':''})
    }
  }
  Object.assign(rows[0],{project:'missing',issued:new Date(Date.now()-3600000).toISOString()})
  Object.assign(rows[6],{carrier:'deleted',color:rows[0].color,items:rows[0].items,
    total:rows[0].total,cod:rows[0].cod,phone:rows[0].phone,name:rows[0].name,created:rows[0].created,
    city:rows[0].city,branch:rows[0].branch,first:'',project:''})
  return {today,checked,health:'',rows,missing:0}
}
