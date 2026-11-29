const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict'), cp = require('child_process');
const ROOT = path.resolve(__dirname, '../miniprogram');
const clone=x=>JSON.parse(JSON.stringify(x)); const eq=(a,b)=>assert.deepEqual(clone(a),clone(b));
const files=(dir)=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(d=>d.isDirectory()?files(path.join(dir,d.name)):[path.join(dir,d.name)]);
const appConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
const packages = (appConfig.subPackages || appConfig.subpackages || []).map(p => ({ ...p, directory: path.resolve(ROOT, p.root) }));
const inside = (file, directory) => file === directory || file.startsWith(directory + path.sep);
function validateStyleImport(from, spec, subPackages = packages, exists = file => fs.existsSync(file) && fs.statSync(file).isFile()) {
 const target = spec.startsWith('/') ? path.resolve(ROOT, spec.slice(1)) : path.resolve(path.dirname(from), spec);
 const label = path.relative(ROOT, from) + ' @import ' + spec;
 assert.ok(inside(target, ROOT), label + ': 样式路径超出小程序目录');
 assert.equal(path.extname(target), '.wxss', label + ': 必须导入 WXSS 文件');
 assert.ok(exists(target), label + ': 样式文件不存在');
 const owner = file => subPackages.find(p => inside(file, p.directory));
 const sourcePackage = owner(from), targetPackage = owner(target);
 assert.ok(sourcePackage || !targetPackage, label + ': 主包不能导入分包样式');
 assert.ok(!sourcePackage || !targetPackage || sourcePackage.directory === targetPackage.directory, label + ': 分包不能导入其他分包样式');
 assert.ok(!sourcePackage || !sourcePackage.independent || targetPackage, label + ': 独立分包不能导入主包样式');
 return target;
}
function checkStyleImports(file) {
 const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
 const pattern = /@import\s+(?:url\(\s*)?(?:(["'])(.*?)\1|([^\s;)]+))\s*\)?\s*;/g;
 for (const match of code.matchAll(pattern)) validateStyleImport(file, match[2] || match[3]);
 assert.ok(!code.replace(pattern, '').match(/@import\b/), path.relative(ROOT, file) + ': 无法识别的 WXSS @import 语法');
}
function validateWxmlExpression(expression, label) {
 const code = expression.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '');
 assert.ok(!/&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i.test(code), label + ': WXML 表达式不能用 HTML 实体转义运算符，请直接使用 >、<、&& 等');
 assert.ok(!/`|=>|\?\.|\?\?/.test(code), label + ': WXML 表达式不支持模板字符串、箭头函数、可选链或空值合并');
}
function harness(){
 const storage=new Map(), events=[], calls=[], cache=new Map(), app={ready:Promise.resolve(),globalData:{menuMode:'dinein',settings:{},isOwner:true,isAdmin:true,tableId:'t1',tmplIds:{}},login:async()=>({isOwner:true}),applyScene(){}};
 let apiFn=async()=>({}); let registered;
 const wx={getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,clone(v)),showToast:r=>events.push(['toast',r]),showModal:r=>r.success({confirm:true,content:r.content||''}),requestPayment:r=>r.success({}),navigateTo:r=>events.push(['navigate',r.url]),redirectTo:r=>events.push(['redirect',r.url]),switchTab:r=>events.push(['tab',r.url]),navigateBack:()=>events.push(['back']),setNavigationBarTitle(){},nextTick:()=>{},stopPullDownRefresh(){},showLoading(){},hideLoading(){},vibrateLong(){},getWindowInfo:()=>({statusBarHeight:20})};
 const api={call:async(action,params,opts)=>{calls.push({action,params:clone(params||{}),opts});return apiFn(action,params,opts)}};
 function load(file){file=path.resolve(file);if(cache.has(file))return cache.get(file).exports;const mod={exports:{}};cache.set(file,mod);const req=name=>{const f=path.resolve(path.dirname(file),name)+'.js';if(name.endsWith('utils/api')||f===path.join(ROOT,'utils/api.js'))return api;return load(f)};const context={require:req,module:mod,exports:mod.exports,wx,getApp:()=>app,Page:def=>registered=def,Component:def=>registered=def,App:def=>registered=def,console,Date,Math,Map,Set,Promise,setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,clearInterval(){}};vm.runInNewContext(fs.readFileSync(file,'utf8'),context,{filename:file});return mod.exports}
 function page(rel){registered=null;load(path.join(ROOT,rel+'.js'));const p=registered;assert.ok(p);const instance={...p,...p.methods,data:clone(p.data||{})};instance.setData=patch=>{for(const [key,value]of Object.entries(patch)){const steps=key.replace(/\[(\d+)\]/g,'.$1').split('.');let obj=instance.data;for(const [i,k]of steps.entries()){if(i===steps.length-1)obj[k]=value;else obj=obj[k]||(obj[k]=/^\d+$/.test(steps[i+1])?[]:{})}}};return instance}
 return {page,load,app,wx,storage,events,calls,api(fn){apiFn=fn}};
}
let passed=0;async function test(name,fn){await fn();passed++;console.log('PASS '+name)}
const ev=(dataset={},detail={})=>({currentTarget:{dataset},detail});const defer=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};
(async()=>{
 await test('主包图片和音频总大小不超过 200 KB', () => {
  const media = files(ROOT).filter(file =>
   /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|mp3|m4a|aac|wav|ogg|flac)$/i.test(file) &&
   !packages.some(pkg => inside(file, pkg.directory))
  );
  const bytes = media.reduce((sum, file) => sum + fs.statSync(file).size, 0);
  assert.ok(bytes <= 200 * 1024, `主包图片和音频合计 ${bytes} 字节，超过 200 KB`);
 });
 await test('WXML 表达式拒绝实体运算符和不支持的 JavaScript 语法', () => {
  for (const expression of ['heroProducts.length &lt; 10', 'a &amp;&amp; b', 'a &#38;&#38; b']) assert.throws(() => validateWxmlExpression(expression, '回归样例'), /HTML 实体/);
  for (const expression of ['items.map(x => x)', '`商品${name}`', 'wallet?.balance', 'value ?? 0']) assert.throws(() => validateWxmlExpression(expression, '回归样例'), /不支持/);
  for (const expression of ['10 > heroProducts.length && heroCandidates.length', 'index === 0', "show ? 'A &amp; B' : ''", '{ name: product.name }']) validateWxmlExpression(expression, '合法样例');
  for (const file of files(ROOT).filter(file => file.endsWith('.wxml'))) {
   const code = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
   for (const match of code.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const line = code.slice(0, match.index).split('\n').length;
    validateWxmlExpression(match[1], path.relative(ROOT, file) + ':' + line);
   }
  }
 });
 await test('WXSS 引用存在且符合主包、分包和独立分包边界', () => {
  for (const file of files(ROOT).filter(file => file.endsWith('.wxss'))) checkStyleImports(file);
  const member = path.join(ROOT, 'pages/member/member.wxss');
  assert.equal(validateStyleImport(member, '../../app.wxss'), path.join(ROOT, 'app.wxss'));
  assert.throws(() => validateStyleImport(member, '../../admin/admin.wxss'), /主包不能导入分包样式/);
  assert.throws(() => validateStyleImport(member, './missing-style.wxss'), /样式文件不存在/);
  assert.throws(() => validateStyleImport(member, '../../../../outside.wxss'), /超出小程序目录/);
  const virtualPackages = packages.concat([{ directory: path.join(ROOT, 'second') }, { directory: path.join(ROOT, 'independent'), independent: true }]);
  assert.throws(() => validateStyleImport(path.join(ROOT, 'admin/order/order.wxss'), '../../second/shared.wxss', virtualPackages, () => true), /分包不能导入其他分包样式/);
  assert.throws(() => validateStyleImport(path.join(ROOT, 'independent/page.wxss'), '../app.wxss', virtualPackages, () => true), /独立分包不能导入主包样式/);
 });
 await test('页面配置不使用无效分享开关', () => {
  const routes = appConfig.pages.concat((appConfig.subPackages || appConfig.subpackages || []).flatMap(p => p.pages.map(route => p.root + '/' + route)));
  for (const route of routes) {
   const config = JSON.parse(fs.readFileSync(path.join(ROOT, route + '.json'), 'utf8'));
   for (const key of ['enableShareAppMessage', 'enableShareTimeline']) assert.ok(!(key in config), route + '.json: 无效页面配置 ' + key);
  }
 });
 await test('页面注册、组件文件、事件处理与 WXML 标签完整',()=>{const app=JSON.parse(fs.readFileSync(path.join(ROOT,'app.json')));const routes=app.pages.concat(app.subPackages.flatMap(s=>s.pages.map(p=>s.root+'/'+p)));for(const route of routes)for(const ext of ['js','json','wxml','wxss'])assert.ok(fs.existsSync(path.join(ROOT,route+'.'+ext)),route+'.'+ext);for(const file of files(ROOT).filter(f=>f.endsWith('.json'))){const json=JSON.parse(fs.readFileSync(file));for(const c of Object.values(json.usingComponents||{})){const base=c.startsWith('/')?path.join(ROOT,c):path.resolve(path.dirname(file),c);for(const ext of ['js','json','wxml','wxss'])assert.ok(fs.existsSync(base+'.'+ext),base+'.'+ext)}}for(const file of files(ROOT).filter(f=>f.endsWith('.wxml'))){const code=fs.readFileSync(file,'utf8').replace(/<!--[\s\S]*?-->/g,'');const h=harness(),p=h.page(path.relative(ROOT,file).slice(0,-5));for(const m of code.matchAll(/(?:bind|catch)(?::)?[\w-]+="([A-Za-z_]\w*)"/g))assert.equal(typeof p[m[1]],'function',file+':'+m[1]);const stack=[];for(const m of code.matchAll(/<\/?[a-zA-Z][\w-]*(?:[^<>"']|"[^"]*"|'[^']*')*>/g)){const tag=m[0],name=tag.match(/^<\/?([\w-]+)/)[1];if(tag.startsWith('</'))assert.equal(stack.pop(),name,file+':'+tag);else if(!tag.endsWith('/>'))stack.push(name)}assert.equal(stack.length,0,file+' unclosed '+stack);for(const m of code.matchAll(/\{\{([\s\S]*?)\}\}/g))assert.ok(!/\.(?:indexOf|includes|map|filter|find)\s*\(/.test(m[1]),file)}});
 await test('首页两入口与旧邮寄菜单链接归入堂食/外卖',()=>{const h=harness(),home=h.page('pages/index/index');home.goMenu(ev({mode:'takeout'}));assert.equal(h.app.globalData.menuMode,'takeout');eq(h.events.at(-1),['tab','/pages/menu/menu']);const menu=h.page('pages/menu/menu');menu.onLoad({mode:'mail'});assert.equal(h.app.globalData.menuMode,'takeout');home.goMenu(ev({mode:'dinein'}));assert.equal(h.app.globalData.menuMode,'dinein')});
 await test('特色商品保留后台顺序、可售价格与空单多项轮播状态', async () => {
  const h = harness(), p = h.page('pages/index/index');
  const first = { _id: 'first', name: '商品一', dinein: true, images: ['one.jpg'], skus: [{ price: 400, stock: null }] };
  const second = { _id: 'second', name: '商品二', pickup: true, images: ['two.jpg'], skus: [{ price: 100, stock: 0 }, { price: 800, stock: 2 }, { price: 600, stock: 3 }] };
  h.api(() => ({ heroProducts: [second, first, second, { ...first, _id: 'archived', archived: true }, { ...first, _id: 'off', onSale: false }, { ...first, _id: 'sold', skus: [{ price: 200, stock: 0 }] }], heroProduct: first, featured: [first], groups: [] }));
  await p.load();
  eq(p.data.heroProducts.map(product => product._id), ['second', 'first']);
  assert.equal(p.data.heroProducts[0].displayPrice, 600);
  assert.equal(p.data.heroProducts[0].priceFrom, true);
  p.goProduct(ev({ shelf: 'hero', i: 0 }));
  assert.equal(h.app.globalData.menuMode, 'takeout');
  p.goProduct(ev({ shelf: 'hero', i: 1 }));
  assert.equal(h.app.globalData.menuMode, 'dinein');
  p.onHeroChange(ev({}, { current: 1 }));
  h.api(() => ({ heroProducts: [first], featured: [], groups: [] }));
  await p.load();
  assert.equal(p.data.heroProducts.length, 1);
  assert.equal(p.data.heroIndex, 0);
  h.api(() => ({ heroProducts: [], featured: [first], groups: [] }));
  await p.load();
  assert.equal(p.data.heroProducts.length, 0);
  const template = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');
  assert.ok(template.includes('wx:if="{{heroProducts.length}}"'));
  for (const attribute of ['circular', 'autoplay', 'indicator-dots']) assert.ok(template.includes(attribute + '="{{heroProducts.length > 1}}"'));
  assert.ok(template.indexOf('feature-swiper') < template.indexOf('正在开团'));
 });
 await test('旧云端特色商品按旧主打优先去重，缺主打时使用今日商品', async () => {
  const h = harness(), p = h.page('pages/index/index');
  const one = { _id: 'one', name: '商品一', dinein: true, skus: [{ price: 100, stock: 2 }] };
  const two = { _id: 'two', name: '商品二', delivery: true, skus: [{ price: 200, stock: null }] };
  h.api(() => ({ heroProduct: two, featured: [one, two], groups: [] }));
  await p.load();
  eq(p.data.heroProducts.map(product => product._id), ['two', 'one']);
  h.api(() => ({ featured: [one, two], groups: [] }));
  await p.load();
  eq(p.data.heroProducts.map(product => product._id), ['one', 'two']);
  p.goProduct(ev({ i: 1 }));
  assert.equal(h.app.globalData.menuMode, 'takeout');
 });
 await test('手绘图只在店招且避让胶囊，入口保留大字和日期', () => {
  const h = harness(), p = h.page('pages/index/index');
  h.wx.getWindowInfo = () => ({ statusBarHeight: 44, windowWidth: 390 });
  h.wx.getMenuButtonBoundingClientRect = () => ({ left: 296 });
  p.onLoad();
  assert.equal(p.data.capsuleInset, 106);
  assert.ok(p.data.dateText);
  const template = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');
  assert.ok(template.includes('class="logo" src="/images/hero.png"'));
  assert.equal((template.match(/\/images\/hero\.png/g) || []).length, 1);
  assert.ok(template.includes('padding-right: {{capsuleInset}}px'));
  assert.ok(!template.includes('door-s'));
  assert.ok(template.includes('进店坐坐') && template.includes('外卖跑腿'));
 });
 await test('快速切换菜单不会串商品或同步错购物车',async()=>{const h=harness(),p=h.page('pages/menu/menu'),a=defer(),b=defer();h.api((action,params)=>params.mode==='dinein'?a.promise:b.promise);p.setData({mode:'dinein'});const first=p.loadMenu();p.setData({mode:'takeout'});const second=p.loadMenu();const product=id=>({ _id:id,name:id,categoryId:'c',skus:[{id:'s',price:100,stock:5}]});b.resolve({categories:[{_id:'c'}],products:[product('B')]});await second;a.resolve({categories:[{_id:'c'}],products:[product('A')]});await first;assert.equal(p.products[0]._id,'B');assert.equal(p.data.sections[0].products[0]._id,'B')});
 await test('团购分类保持原下标，同商品多规格仍在托盘',async()=>{const h=harness(),p=h.page('pages/group/group'),cart=h.load(path.join(ROOT,'utils/cart.js'));p.onLoad({id:'g'});const line=(sku,cat)=>({productId:'p',skuId:sku,name:'面包',skuName:sku,price:100,stock:10,sold:0,categoryId:cat});cart.change(p.scope,{...line('s1','c1'),max:10},1);cart.change(p.scope,{...line('s2','c2'),max:10},2);h.api(()=>({_id:'g',title:'团',startAt:Date.now()-1000,endAt:Date.now()+10000,items:[line('s1','c1'),line('s2','c2')]}));await p.load();assert.equal(p.data.sum.count,3);p.pickCategory(ev({id:'c2'}));assert.equal(p.data.visibleItems[0].originalIndex,1);p.change(ev({i:p.data.visibleItems[0].originalIndex},{delta:1}));assert.equal(p.data.sum.bySku['p|s2'],3);assert.equal(p.data.sum.bySku['p|s1'],1)});
 await test('后端不可配送时禁付，过期报价不覆盖新选择',async()=>{const h=harness(),p=h.page('pages/checkout/checkout');p.setData({mode:'takeout',fulfillment:'courier',ship:{name:'顾客',phone:'13800000000',detail:'远处',lat:1,lng:2},lines:[{productId:'p',skuId:'s',qty:1}]});h.api(()=>({fulfillment:'courier',total:100,options:[{fulfillment:'courier',available:false,reason:'超出配送范围'},{fulfillment:'express',available:false}]}));await p.refreshQuote();assert.equal(p.data.quoteReady,false);await p.submit();assert.equal(h.calls.filter(c=>c.action==='createOrder').length,0);const a=defer(),b=defer();h.api((act,params)=>params.fulfillment==='courier'?a.promise:b.promise);const old=p.refreshQuote();p.setData({fulfillment:'pickup'});const current=p.refreshQuote();b.resolve({fulfillment:'pickup',total:100,options:[{fulfillment:'pickup',available:true}]});await current;a.resolve({fulfillment:'courier',total:900,options:[{fulfillment:'courier',available:true}]});await old;assert.equal(p.data.quote.fulfillment,'pickup');assert.equal(p.data.quoteReady,true)});
 await test('余额足额才可整单支付，普通配送不会转换快递',async()=>{const h=harness(),p=h.page('pages/checkout/checkout');p.scope='takeout';p.token='stable';p.setData({mode:'takeout',fulfillment:'courier',method:'balance',wallet:{availableBalance:99},quote:{total:100},quoteReady:true,ship:{name:'顾客',phone:'13800000000',detail:'小区',lat:1,lng:2},lines:[{productId:'p',skuId:'s',qty:2}],remark:'少冰'});await p.submit();assert.equal(h.calls.length,0);p.setData({wallet:{availableBalance:100}});h.api(action=>action==='createOrder'?{_id:'O1'}:{paid:true});await p.submit();eq(h.calls.find(c=>c.action==='payOrder').params,{id:'O1',method:'balance'});const payload=h.calls.find(c=>c.action==='createOrder').params;assert.equal(payload.source,'menu');assert.equal(payload.fulfillment,'courier');assert.equal(payload.address.detail,'小区');assert.equal(payload.requestId,'stable')});
 await test('团购仅提供该团允许的模式与交付方式',async()=>{const h=harness(),p=h.page('pages/checkout/checkout');h.api(action=>action==='group'?{allowedFulfillments:['express'],items:[]}:action==='wallet'?{availableBalance:0}:{fulfillment:'express',options:[{fulfillment:'express',available:true}],total:100});await p.onLoad({source:'group',mode:'dinein',groupId:'g'});assert.equal(p.data.mode,'takeout');assert.equal(p.data.canDinein,false);assert.equal(p.data.fulfillment,'express');p.switchMode(ev({mode:'dinein'}));assert.equal(p.data.mode,'takeout')});
 await test('支付确认只认成功状态，不误报 awaiting_payment',async()=>{const h=harness(),p=h.load(path.join(ROOT,'utils/pay.js'));h.api(action=>action==='payChange'?{payment:{nonceStr:'n'}}:{status:'awaiting_payment'});assert.equal(await p.payChange('C1'),false);h.api(action=>action==='payChange'?{payment:{nonceStr:'n'}}:{status:'applied'});assert.equal(await p.payChange('C1'),true)});
 await test('后台改单发送报价令牌，报价变化后清空预览',async()=>{const h=harness(),p=h.page('admin/order/order');p.id='O1';p.setData({o:{items:[],status:'paid'},changeLines:[{productId:'p',skuId:'s',qty:1}],changeAddress:{name:'顾客'},changePreview:{difference:100,total:200,quoteToken:'quote-1'}});h.api(action=>{if(action==='createOrderChange')throw new Error('报价已变化，请重新预览后确认');return {items:[]}});await p.submitChange();assert.equal(h.calls[0].params.quoteToken,'quote-1');assert.ok(h.calls[0].params.requestId);assert.equal(p.data.changePreview,null);p.setData({changePreview:{total:999}});h.api(()=>{throw new Error('不可修改')});await p.previewChange();assert.equal(p.data.changePreview,null)});
 await test('手工交寄保护已有面单，退款恢复库存使用行标识',async()=>{const h=harness(),p=h.page('admin/order/order');p.setData({o:{fulfillment:'express',status:'paid',shipmentId:'waybill'}});p.openShip();assert.equal(p.data.shipOpen,false);p.setData({o:{fulfillment:'express',status:'paid'}});p.openShip();assert.equal(p.data.shipOpen,true);p.id='O1';p.setData({o:{shippingFee:500,items:[{productId:'p',skuId:'s',qty:3,refundedQty:1,price:100}],status:'paid'}});p.refund();assert.equal(p.data.refundLines[0].maxQty,2);assert.equal(p.data.refundLines[0].lineId,'p:s');p.refundQty(ev({i:0},{value:'1'}));p.refundShipping(ev({}, {value:'1'}));h.api(action=>action==='refundOrder'?{status:'processing'}:{items:[]});await p.submitRefund();const call=h.calls.find(c=>c.action==='refundOrder');eq(call.params.items,[{lineId:'p:s',qty:1}]);assert.equal(call.params.shippingAmount,100);assert.ok(!h.events.some(e=>e[0]==='toast'&&e[1].title==='退款成功'))});
 await test('合单邮费使用持久批次，未完成时不宣称已退款',async()=>{const h=harness(),p=h.page('admin/group-summary/group-summary');p.onLoad({id:'g'});const group={id:'merge',totalShipping:1000,expectedShippingYuan:'5',orderIds:['O1','O2']};p.setData({s:{mergeGroups:[group]}});h.api(action=>action==='refundMergedShipping'?{id:'B1',status:'processing',results:[{orderId:'O1',status:'processing'}]}:action==='shippingRefundBatch'?{id:'B1',status:'success',results:[{orderId:'O1',status:'success'}]}:{title:'团',orders:[],mergeGroups:[group]});await p.refundMerged(ev({i:0}));await new Promise(r=>setImmediate(r));assert.equal(h.storage.get('shipping-refund:g'),'B1');assert.equal(p.data.shippingBatch.status,'processing');assert.equal(h.calls.filter(c=>c.action==='refundOrder').length,0);assert.ok(!h.events.some(e=>e[0]==='toast'&&e[1].title==='邮费差额已退回'));await p.pollShippingBatch();assert.equal(p.data.shippingBatch.statusText,'已完成');const restored=harness();restored.storage.set('shipping-refund:g','B1');const page=restored.page('admin/group-summary/group-summary');page.onLoad({id:'g'});assert.equal(page.shippingBatchId,'B1')});
 await test('归档带恢复入口，备好状态立即更新',async()=>{const h=harness(),p=h.page('admin/orders/orders');p.setData({list:[{_id:'O1',type:'pickup',status:'paid',preparationStatus:'preparing'}]});h.api(()=>({}));p.ready(ev({id:'O1'}));await new Promise(r=>setImmediate(r));assert.equal(p.data.list[0].preparationStatus,'ready');p.toggleArchived(ev({}, {value:true}));await new Promise(r=>setImmediate(r));eq(h.calls.find(c=>c.action==='adminOrders').params,{tab:'all',page:0,includeArchived:true});p.reload=async()=>{};await p.restore(ev({id:'O1'}));eq(h.calls.find(c=>c.action==='restoreOrder').params,{id:'O1'})});
 await test('正式流水默认排除测试充值，切换后可查看测试标识',()=>{const h=harness(),p=h.page('admin/finance/finance');p.rawRows=[{mock:true,cashDelta:500,walletDelta:500},{cashDelta:100,walletDelta:100}];p.rawTopups=[{_id:'real'},{_id:'test',mock:true}];p.renderRows();assert.equal(p.data.summary.cash,100);assert.equal(p.data.topups.length,1);p.toggleMock(ev({}, {value:true}));assert.equal(p.data.summary.cash,600);assert.equal(p.data.topups.length,2)});

 await test('推荐标识保留顾客选择，规格分析沿用后端净数量',async()=>{const h=harness(),p=h.page('pages/checkout/checkout');p.setData({mode:'takeout',fulfillment:'pickup'});h.api(()=>({fulfillment:'pickup',recommendedFulfillment:'courier',options:[{fulfillment:'pickup',available:true},{fulfillment:'courier',available:true}],total:100}));await p.refreshQuote();assert.equal(p.data.fulfillment,'pickup');assert.equal(p.data.quote.recommendedFulfillment,'courier');assert.ok(fs.readFileSync(path.join(ROOT,'pages/checkout/checkout.wxml'),'utf8').includes('quote.recommendedFulfillment === item.fulfillment'));const stats=h.page('admin/stats/stats');h.api(()=>({days:[{date:'11-16',income:100,count:1}],top:[],income:100,count:1,specifications:[{id:'p:s',name:'面包 · 小份',qty:2,amount:100}]}));await stats.load();assert.equal(stats.data.s.specifications[0].qty,2);assert.ok(fs.readFileSync(path.join(ROOT,'admin/stats/stats.wxml'),'utf8').includes('wx:for="{{s.specifications}}"'))});
 await test('核销状态变化自动刷新凭证，已支付补款不重复展示付款按钮',async()=>{const h=harness(),p=h.page('pages/order/order');p.id='O1';p.setData({o:{status:'paid',preparationStatus:'queued'}});h.api(()=>({status:'paid',preparationStatus:'queued',verificationAt:123}));let reloads=0;p.load=async()=>reloads++;await p.poll();assert.equal(reloads,1);const h2=harness(),other=h2.page('pages/order/order');other.id='O2';h2.api(action=>action==='order'?{status:'paid',items:[],pendingChange:{status:'paid',difference:100}}:{availableBalance:100});await other.load();assert.equal(other.data.canSupplement,false)});
 await test('会员余额明细隔离模拟来源，不在正式模式支付测试充值',async()=>{const h=harness(),p=h.page('pages/member/member');h.api(()=>({mock:false,availableBalance:100,topupTiers:[100],ledger:[{mock:true,walletDelta:500},{mock:false,walletDelta:100}],topups:[{_id:'T1',mock:true,status:'unpaid',expireAt:Date.now()+100000},{_id:'T2',mock:false,status:'unpaid',expireAt:Date.now()+100000}]}));await p.load();assert.equal(p.data.ledger.length,1);assert.equal(p.data.topups[0].pending,false);assert.equal(p.data.topups[1].pending,true)});
 await test('商品标签未确认提交沿用原请求，成功后复打才创建新任务', async () => {
  const h = harness(), p = h.page('admin/label-printer/label-printer');
  p.onLoad({ orderId: 'O1' });
  const order = { _id: 'O1', orderNo: '261117123456789012', status: 'paid', items: [{ name: '海盐卷', skuName: '小份', qty: 3, refundedQty: 1 }] };
  let submissions = 0;
  h.api((action) => {
   if (action === 'createLabelPrintJob') { submissions++; if (submissions === 1) throw new Error('网络中断'); return { id: 'J1', status: 'queued', labelCount: 2 }; }
   return action === 'adminOrder' ? order : { devices: [{ id: 'D1', name: '标签机', lastSeenAt: Date.now() }], jobs: [] };
  });
  await p.load();
  assert.equal(p.data.order.count, 2); assert.equal(p.data.canPrint, true);
  await p.print();
  const firstRequest = h.calls.find(c => c.action === 'createLabelPrintJob').params;
  assert.ok(firstRequest.requestId); assert.equal(p.data.pendingPrint, true); eq(h.storage.get('label-print-request:O1'), firstRequest);
  p.setData({ devices: [], canPrint: false });
  await p.print();
  const requests = h.calls.filter(c => c.action === 'createLabelPrintJob');
  eq(requests[1].params, firstRequest); assert.equal(p.data.pendingPrint, false); assert.equal(h.storage.get('label-print-request:O1'), null);
  p.setData({ jobs: [{ id: 'J1', status: 'spooled' }] });
  await p.print();
  assert.notEqual(h.calls.filter(c => c.action === 'createLabelPrintJob')[2].params.requestId, firstRequest.requestId);
  const reopened = harness(); reopened.storage.set('label-print-request:O1', firstRequest);
  const restored = reopened.page('admin/label-printer/label-printer'); restored.onLoad({ orderId: 'O1' });
  assert.equal(restored.data.pendingPrint, true); eq(restored.pendingRequest, firstRequest);
 });
 await test('商品标签任务区分未知与队列受理，不能取消正在打印任务', async () => {
  const h = harness(), p = h.page('admin/label-printer/label-printer'); p.onLoad({ orderId: 'O2' });
  h.api(action => action === 'adminOrder' ? { _id: 'O2', status: 'paid', financialLock: 'refund', items: [{ qty: 1 }] } : { devices: [], jobs: [{ id: 'J1', status: 'printing' }, { id: 'J2', status: 'uncertain' }, { id: 'J3', status: 'spooled' }, { id: 'J4', status: 'queued' }] });
  await p.load();
  assert.equal(p.data.canPrint, false);
  eq(p.data.jobs.map(j => j.canCancel), [false, false, false, true]);
  await p.cancel(ev({ id: 'J2' })); assert.equal(h.calls.filter(c => c.action === 'cancelLabelPrintJob').length, 0);
  assert.equal(p.data.jobs[1].statusText, '打印结果待现场核对'); assert.equal(p.data.jobs[2].statusText, '已提交电脑打印队列');
  const page = fs.readFileSync(path.join(ROOT, 'admin/label-printer/label-printer.wxml'), 'utf8');
  assert.ok(page.includes('电脑已受理打印，请现场确认标签出纸'));
  const detail = h.page('admin/order/order'); detail.id = 'O 2'; detail.printLabels();
  eq(h.events.at(-1), ['navigate', '/admin/label-printer/label-printer?orderId=O%202']);
 });
 for(const file of files(ROOT).filter(f=>f.endsWith('.js'))){const check=cp.spawnSync(process.execPath,['--check',file],{encoding:'utf8'});assert.equal(check.status,0,check.stderr)}
 console.log(`Frontend smoke: ${passed} cases passed; JavaScript syntax and all JSON passed.`);
})().catch(e=>{console.error(e);process.exitCode=1});
