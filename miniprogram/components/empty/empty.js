// plain：文案是动态内容（如加载失败原因）时用系统字体，手写子集字体缺字会混入楷体（U19）
Component({ properties: { text: { type: String, value: '这里空空的' }, plain: { type: Boolean, value: false } } });
