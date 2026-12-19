export function fakeStore() {
  const values = new Map();
  let rev = 0;
  return {
    async get(key) { return structuredClone(values.get(key)?.data ?? null); },
    async getWithMetadata(key) { return structuredClone(values.get(key) ?? null); },
    async setJSON(key, data, { onlyIfMatch, onlyIfNew } = {}) {
      if ((onlyIfNew && values.has(key)) || (onlyIfMatch && values.get(key)?.etag !== onlyIfMatch)) return { modified:false };
      values.set(key,{ data:JSON.parse(JSON.stringify(data)),etag:String(++rev) });
      return {modified:true};
    },
    async list({prefix}) { return {blobs:[...values.keys()].filter(k=>k.startsWith(prefix)).map(key=>({key}))}; }
  };
}

export const sampleOrder = {
  orderId:'MIVA-1797600000000-0123456789', totalSum:250, contact:'test@example.com', phone:'0501234567',
  fullName:'Тест Замовлення',city:'Київ',branch:'№1',
  items:[{id:'rezinka-80×200×20', title:'Резинка (80×200×20)', chosenSet:'80×200×20', quantity:1,price:250}]
};
