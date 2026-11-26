// ESLint 9 平面配置。规则刻意宽松：只把“会在运行时出错”的问题设为 error（如未定义变量），
// 其余存量风格问题先设为 warn，逐步清理。运行：npm run lint（需要 Node 18.18 以上）。
// npm run lint 走 tools/check-lint.cjs：error 直接失败；warning 按规则与 tools/lint-baseline.json 比较，只许减少。
import js from '@eslint/js';
import globals from 'globals';

const shared = {
  ...js.configs.recommended.rules,
  'no-undef': 'error',
  'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
  eqeqeq: ['warn', 'smart'],
  'no-empty': ['warn', { allowEmptyCatch: true }],
  'no-prototype-builtins': 'warn',
  'no-useless-escape': 'warn',
  'no-cond-assign': ['warn', 'except-parens'],
  'no-control-regex': 'warn',
  'no-async-promise-executor': 'warn',
  'no-case-declarations': 'warn',
  'no-fallthrough': 'warn',
  'no-inner-declarations': 'off',
  'no-self-assign': 'warn',
  'no-constant-condition': ['warn', { checkLoops: false }],
  'no-unsafe-finally': 'warn',
  'no-sparse-arrays': 'warn',
  'no-misleading-character-class': 'warn',
  'no-unused-private-class-members': 'warn',
  'no-useless-catch': 'warn',
  'no-irregular-whitespace': 'warn',
  'prefer-const': 'off',
  // 趋势指标（审计 code.md RC6）：存量超标的函数和长行记在基线里，新代码不得再增加。
  complexity: ['warn', 25],
  'max-len': [
    'warn',
    // fix/eng4 全仓 Prettier 后去掉 ignoreStrings：超长字符串也要拆行（生成的数据文件用 eslint-disable 单独豁免）。
    { code: 160, ignoreUrls: true, ignoreTemplateLiterals: true, ignoreRegExpLiterals: true },
  ],
  // 审计 code.md RC7：不许裸吞 Promise 错误，至少记录日志（例如 finance.logFail）。
  'no-restricted-syntax': [
    'warn',
    {
      selector:
        "CallExpression[callee.property.name='catch'] > :matches(ArrowFunctionExpression, FunctionExpression)[body.type='BlockStatement'][body.body.length=0]",
      message: '不要用 .catch(() => {}) 吞掉错误：至少 console.error 或写入失败记录',
    },
  ],
};

export default [
  {
    ignores: ['**/node_modules/**', 'miniprogram/miniprogram_npm/**', 'tools/fonts-src/**'],
  },
  {
    linterOptions: { reportUnusedDisableDirectives: 'warn' },
  },
  // 云函数：线上运行时 Nodejs16.13，CommonJS。ecmaVersion 2021 以拦截 16.13 不支持的更新语法。
  {
    files: ['cloudfunctions/**/*.js'],
    languageOptions: {
      ecmaVersion: 2021,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      ...shared,
      // 评审2 P3-9：云函数里 .catch(() => false/null/0/'') 这类只返回字面量的写法同样会吞错，必须先 logError/logFail。
      'no-restricted-syntax': [
        'warn',
        {
          selector:
            "CallExpression[callee.property.name='catch'] > " +
            ":matches(ArrowFunctionExpression, FunctionExpression)[body.type='BlockStatement'][body.body.length=0]",
          message: '不要用 .catch(() => {}) 吞掉错误：至少 console.error 或写入失败记录',
        },
        {
          selector:
            "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression:matches(" +
            "[body.type='Literal'], [body.type='Identifier'], " +
            "[body.type='ObjectExpression'][body.properties.length=0], [body.type='ArrayExpression'][body.elements.length=0])",
          message: '云函数里不要用 .catch(() => 字面量) 静默吞错：先 common.logError / logFail 记录，再返回默认值',
        },
        {
          // 评审4-code P3-1：取代 money-guard 里只认 catch (_) 写法的源码正则；不论异常变量叫什么都拦。
          selector:
            "CatchClause > BlockStatement[body.length=1] > ReturnStatement[argument.type='Literal'][argument.raw='null']",
          message: '不要把所有异常都当成“不存在”返回 null：用 common.isNotFound 区分，其余异常抛出或记录',
        },
      ],
      'no-restricted-globals': [
        'warn',
        { name: 'structuredClone', message: 'Nodejs16.13 云函数运行时没有 structuredClone' },
        { name: 'fetch', message: 'Nodejs16.13 云函数运行时没有全局 fetch，请用 lib/integrations/http.js' },
      ],
    },
  },
  // 小程序：微信运行时全局对象。
  {
    files: ['miniprogram/**/*.js'],
    languageOptions: {
      ecmaVersion: 2021,
      sourceType: 'commonjs',
      globals: {
        ...globals.es2021,
        wx: 'readonly',
        App: 'readonly',
        Page: 'readonly',
        Component: 'readonly',
        Behavior: 'readonly',
        getApp: 'readonly',
        getCurrentPages: 'readonly',
        requirePlugin: 'readonly',
        require: 'readonly',
        module: 'writable',
        exports: 'writable',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        __wxConfig: 'readonly',
      },
    },
    rules: shared,
  },
  // 本地工具与测试：开发机 Node（18+），按扩展名区分模块类型。
  {
    files: ['tools/**/*.js', 'tools/**/*.cjs', '*.js', '*.cjs'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: { ...globals.node } },
    rules: shared,
  },
  {
    files: ['tools/**/*.mjs', '*.mjs'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'module', globals: { ...globals.node } },
    rules: shared,
  },
];
