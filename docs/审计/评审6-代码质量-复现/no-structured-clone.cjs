// 模拟 Node 16.13 的全局对象：没有 structuredClone（Node 17 才加入）。只给 p3-node16-lint-rules 复现用。
delete globalThis.structuredClone;
