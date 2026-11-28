/**
 * Per-language tree-sitter node types. This is the only language-specific
 * table in the indexer; everything downstream works on the extracted facts.
 * Adding a language = adding an entry here (if tree-sitter-wasms ships it).
 */
export interface LangSpec {
  id: string;
  wasm: string; // file name inside tree-sitter-wasms/out
  exts: string[];
  /** definition node type → kind ("function" becomes "method" inside a class) */
  defs: Record<string, 'function' | 'class'>;
  /** call-like node types */
  calls: string[];
  /** import-like node types; the module specifier is pulled from string/path children */
  imports: string[];
  /** call names that act as imports when given a string argument (require, include...) */
  importCalls?: string[];
  /** anonymous function node types (lambdas, closures, blocks) */
  lambdas: string[];
  /** decorator/annotation/attribute node types */
  decorators: string[];
  /** wrapper whose "value" child may be a lambda — gives the lambda a name (JS const f = () => {}) */
  namedLambdaHolders?: string[];
}

const JS_LIKE: Omit<LangSpec, 'id' | 'wasm' | 'exts'> = {
  defs: {
    function_declaration: 'function',
    generator_function_declaration: 'function',
    method_definition: 'function',
    class_declaration: 'class',
    abstract_class_declaration: 'class',
  },
  calls: ['call_expression', 'new_expression'],
  imports: ['import_statement', 'export_statement'],
  importCalls: ['require', 'import'],
  lambdas: ['arrow_function', 'function_expression', 'function', 'generator_function'],
  decorators: ['decorator'],
  namedLambdaHolders: ['variable_declarator', 'public_field_definition', 'field_definition', 'pair', 'assignment_expression'],
};

export const LANGS: LangSpec[] = [
  { id: 'typescript', wasm: 'tree-sitter-typescript.wasm', exts: ['.ts', '.mts', '.cts'], ...JS_LIKE },
  { id: 'tsx', wasm: 'tree-sitter-tsx.wasm', exts: ['.tsx'], ...JS_LIKE },
  { id: 'javascript', wasm: 'tree-sitter-javascript.wasm', exts: ['.js', '.mjs', '.cjs', '.jsx'], ...JS_LIKE },
  {
    id: 'python',
    wasm: 'tree-sitter-python.wasm',
    exts: ['.py', '.pyi'],
    defs: { function_definition: 'function', class_definition: 'class' },
    calls: ['call'],
    imports: ['import_statement', 'import_from_statement'],
    lambdas: ['lambda'],
    decorators: ['decorator'],
    namedLambdaHolders: ['assignment'],
  },
  {
    id: 'go',
    wasm: 'tree-sitter-go.wasm',
    exts: ['.go'],
    defs: { function_declaration: 'function', method_declaration: 'function', type_spec: 'class' },
    calls: ['call_expression', 'composite_literal'],
    imports: ['import_spec'],
    lambdas: ['func_literal'],
    decorators: [],
    namedLambdaHolders: ['short_var_declaration', 'var_spec'],
  },
  {
    id: 'rust',
    wasm: 'tree-sitter-rust.wasm',
    exts: ['.rs'],
    defs: { function_item: 'function', struct_item: 'class', enum_item: 'class', trait_item: 'class', impl_item: 'class' },
    calls: ['call_expression', 'macro_invocation', 'struct_expression'],
    imports: ['use_declaration', 'mod_item'],
    lambdas: ['closure_expression'],
    decorators: ['attribute_item'],
    namedLambdaHolders: ['let_declaration'],
  },
  {
    id: 'java',
    wasm: 'tree-sitter-java.wasm',
    exts: ['.java'],
    defs: {
      method_declaration: 'function',
      constructor_declaration: 'function',
      class_declaration: 'class',
      interface_declaration: 'class',
      enum_declaration: 'class',
      record_declaration: 'class',
    },
    calls: ['method_invocation', 'object_creation_expression'],
    imports: ['import_declaration'],
    lambdas: ['lambda_expression'],
    decorators: ['annotation', 'marker_annotation'],
  },
  {
    id: 'kotlin',
    wasm: 'tree-sitter-kotlin.wasm',
    exts: ['.kt', '.kts'],
    defs: { function_declaration: 'function', class_declaration: 'class', object_declaration: 'class' },
    calls: ['call_expression'],
    imports: ['import_header'],
    lambdas: ['lambda_literal', 'anonymous_function'],
    decorators: ['annotation'],
  },
  {
    id: 'c_sharp',
    wasm: 'tree-sitter-c_sharp.wasm',
    exts: ['.cs'],
    defs: {
      method_declaration: 'function',
      constructor_declaration: 'function',
      local_function_statement: 'function',
      class_declaration: 'class',
      interface_declaration: 'class',
      struct_declaration: 'class',
      record_declaration: 'class',
    },
    calls: ['invocation_expression', 'object_creation_expression'],
    imports: ['using_directive'],
    lambdas: ['lambda_expression', 'anonymous_method_expression'],
    decorators: ['attribute'],
  },
  {
    id: 'c',
    wasm: 'tree-sitter-c.wasm',
    exts: ['.c', '.h'],
    defs: { function_definition: 'function', struct_specifier: 'class' },
    calls: ['call_expression'],
    imports: ['preproc_include'],
    lambdas: [],
    decorators: [],
  },
  {
    id: 'cpp',
    wasm: 'tree-sitter-cpp.wasm',
    exts: ['.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx'],
    defs: { function_definition: 'function', class_specifier: 'class', struct_specifier: 'class' },
    calls: ['call_expression', 'new_expression'],
    imports: ['preproc_include'],
    lambdas: ['lambda_expression'],
    decorators: [],
  },
  {
    id: 'ruby',
    wasm: 'tree-sitter-ruby.wasm',
    exts: ['.rb', '.rake'],
    defs: { method: 'function', singleton_method: 'function', class: 'class', module: 'class' },
    calls: ['call'],
    imports: [],
    importCalls: ['require', 'require_relative', 'load'],
    lambdas: ['do_block', 'block', 'lambda'],
    decorators: [],
  },
  {
    id: 'php',
    wasm: 'tree-sitter-php.wasm',
    exts: ['.php'],
    defs: {
      function_definition: 'function',
      method_declaration: 'function',
      class_declaration: 'class',
      interface_declaration: 'class',
      trait_declaration: 'class',
    },
    calls: ['function_call_expression', 'member_call_expression', 'scoped_call_expression', 'object_creation_expression'],
    imports: ['namespace_use_declaration', 'require_expression', 'require_once_expression', 'include_expression', 'include_once_expression'],
    lambdas: ['anonymous_function_creation_expression', 'arrow_function', 'anonymous_function'],
    decorators: ['attribute'],
  },
  {
    id: 'swift',
    wasm: 'tree-sitter-swift.wasm',
    exts: ['.swift'],
    defs: { function_declaration: 'function', class_declaration: 'class', protocol_declaration: 'class' },
    calls: ['call_expression'],
    imports: ['import_declaration'],
    lambdas: ['lambda_literal'],
    decorators: ['attribute'],
  },
  {
    id: 'scala',
    wasm: 'tree-sitter-scala.wasm',
    exts: ['.scala', '.sc'],
    defs: { function_definition: 'function', class_definition: 'class', object_definition: 'class', trait_definition: 'class' },
    calls: ['call_expression'],
    imports: ['import_declaration'],
    lambdas: ['lambda_expression'],
    decorators: ['annotation'],
  },
  {
    id: 'lua',
    wasm: 'tree-sitter-lua.wasm',
    exts: ['.lua'],
    defs: { function_declaration: 'function' },
    calls: ['function_call'],
    imports: [],
    importCalls: ['require'],
    lambdas: ['function_definition'],
    decorators: [],
  },
  {
    id: 'dart',
    wasm: 'tree-sitter-dart.wasm',
    exts: ['.dart'],
    defs: { function_signature: 'function', method_signature: 'function', class_definition: 'class' },
    calls: [],
    imports: ['import_or_export'],
    lambdas: ['function_expression'],
    decorators: ['annotation'],
  },
  {
    id: 'bash',
    wasm: 'tree-sitter-bash.wasm',
    exts: ['.sh', '.bash'],
    defs: { function_definition: 'function' },
    calls: ['command'],
    imports: [],
    importCalls: ['source', '.'],
    lambdas: [],
    decorators: [],
  },
];

/** Single-file components: the <script> block is parsed as TS/JS. */
export const SFC_EXTS = ['.vue', '.svelte', '.astro'];

const byExt = new Map<string, LangSpec>();
for (const l of LANGS) for (const e of l.exts) byExt.set(e, l);

export function langForPath(p: string): LangSpec | undefined {
  const dot = p.lastIndexOf('.');
  if (dot < 0) return undefined;
  const ext = p.slice(dot).toLowerCase();
  if (SFC_EXTS.includes(ext)) return byExt.get('.ts');
  return byExt.get(ext);
}

export function isIndexable(p: string): boolean {
  return langForPath(p) !== undefined;
}
