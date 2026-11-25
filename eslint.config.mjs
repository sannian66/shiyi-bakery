// ESLint 9 平面配置。规则刻意宽松：只把“会在运行时出错”的问题设为 error（如未定义变量），
// 其余存量风格问题先设为 warn，逐步清理。运行：npm run lint（需要 Node 18.18 以上）。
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
};

export default [
  {
    ignores: [
      '**/node_modules/**',
      'miniprogram/miniprogram_npm/**',
      'tools/fonts-src/**',
      'outputs/**',
      '.answer-me-with-html/**',
      'server/**',
    ],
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
