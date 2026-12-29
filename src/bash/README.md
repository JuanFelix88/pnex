# Análise de Bash durante a edição

O analisador não lê o terminal, não interpreta sequências ANSI e não executa a entrada.
Recebe o texto inteiro em edição (inclusive quebras de linha) e devolve **intervalos
ordenados, sem sobreposição**, em unidades UTF-16, com fim exclusivo. Use
`text.slice(start, end)`. Esses índices **não** são bytes, pontos de código nem
colunas do terminal. Para pintar células, mantenha o mapeamento para a linha original
(incluindo emoji, caracteres largos e combinantes).

## Cliente TypeScript

Exemplo para Vite, tanto na página quanto em um worker:

```ts
import { CommandIndex, createHighlighter } from "./bash/vite";

const index = new CommandIndex(); // já reconhece os builtins do Bash 5.2
const bash = await createHighlighter(index);
try {
  index.replace(["git.exe", "grep.exe", "deploy.sh"]); // nomes vindos do host
  const text = "git status | grep 'git' && cd src";
  const spans = bash.highlight(text);
  console.log(spans.filter(s => s.kind === "available")
    .map(s => text.slice(s.start, s.end))); // ["git", "grep", "cd"]
  console.log(bash.highlight(text + " && echo \"$HOME")); // aspas ainda abertas
} finally {
  bash.dispose(); // ao fechar o editor, não por tecla
}
```

Use um analisador por edição independente; reutilize-o entre chamadas. O runtime WASM
e a linguagem são compartilhados por contexto JS. O parser aplica uma edição entre
o prefixo e o sufixo comuns e reaproveita a árvore. A classificação percorre a árvore
inteira, inclusive se só o índice mudou. Após `index.replace(nomes)`, chame
`highlight` de novo com o mesmo texto. Evite repetições sem mudança. Para colagens
grandes, agrupe atualizações e prefira um worker com descarte de resultados obsoletos.

`available` é um comando conhecido (use o verde do tema); `command` é posição de
comando sem reconhecimento, não um erro. As outras categorias são `argument`,
`keyword`, `string`, `variable`, `operator`, `number` e `comment`. Deixe lacunas sem
realce. A gramática recupera erros durante a edição; em construções incompletas
o resultado pode mudar conforme a expressão é fechada. Não há expansão de variáveis,
globs, aliases, funções, resolução de caminhos explícitos ou interpretação de argumentos
de outros programas. Nomes entre aspas ou compostos dinamicamente não são inferidos.

Sem Vite, importe `createBashHighlighter(index, grammar, runtimeUrl?)` de `index.ts`.
Passe a URL ou os bytes de `tree-sitter-bash/tree-sitter-bash.wasm`; no navegador,
informe também a URL de `web-tree-sitter/web-tree-sitter.wasm`. No Node, o runtime
local é automático (exemplo executável em `tests/bash.test.mjs`). Não precisa de CDN,
compilador de gramáticas nem do addon nativo do pacote npm.

## Descoberta no host

`src-tauri/src/bash_commands.rs` depende apenas de std em produção.
Chame **fora da thread de entrada** e guarde o resultado por instalação de Bash:

```rust
let files = bash_commands::discover(std::path::Path::new(
    r"C:\Program Files\Git\bin\bash.exe"
))?; // Vec<String> de nomes, sem diretórios
```

Use apenas o executável de confiança configurado no host. No Windows, um processo
separado com comando fixo (`--noprofile --norc -p`) herda o PATH do Windows,
inclui os caminhos do launcher Git e diretórios MSYS padrão, e usa o
`/usr/bin/cygpath` da instalação para converter a lista. Não roda perfis nem consulta
o PTY. É um **snapshot**, não o ambiente vivo: alterações de perfil, exportações
posteriores e diretórios relativos podem não aparecer. Também é possível passar
um PATH nativo já conhecido a `bash_commands::scan(&path)` (um `&OsStr`). Entradas
não absolutas, ausentes ou inacessíveis são ignoradas; a varredura não é recursiva.
Para atualizar, faça nova descoberta e substitua os nomes. Em Unix a descoberta
usa o PATH do processo e os bits de execução; passe `new CommandIndex(files, false)`
para desativar as regras de nomes do Windows.

No Git Bash 5.2.37 local, nomes de arquivos ignoram caixa e só `.exe` foi
encontrado também sem o sufixo. Builtins e palavras reservadas distinguem caixa.
`type -t` e `command -v` também encontram texto comum sem `-x`; já `compgen -c`
omite, por exemplo, scripts `.cmd`. Por isso o índice aceita `.exe`, `.cmd`, `.bat`,
`.com`, `.sh` e `.bash` pelo nome, e detecta scripts por `#!` ou dois-pontos seguido
de LF, inclusive sem extensão. Aceita também `MZ` sem extensão ou em `.bin` e
`.scr`. Ignora bibliotecas e formatos de dados comuns. É uma heurística de
disponibilidade, não uma validação de binários, ACLs ou do interpretador do script.
Nenhum arquivo encontrado é executado.

## Distribuição e validação

Na web, mantenha a configuração visual separada. Só após autenticação e para uma
sessão Bash, permita obter o snapshot por uma operação dedicada, sem argumentos de
caminho ou shell vindos do cliente. Bastam nomes e a regra de caixa/sufixo;
não serialize PATH, ambiente, diretórios, stderr ou credenciais. Não persista o
índice no navegador. Sirva os dois assets locais como `application/wasm` e permita
`'wasm-unsafe-eval'` no `script-src` sem liberar `'unsafe-eval'` para JavaScript.

Na raiz, com Node 22.18+ ou 24+:

```sh
node --test tests/bash.test.mjs
node tests/bash-bench.mjs
cargo test --manifest-path src-tauri/Cargo.toml --lib bash_commands -- --nocapture
pnpm build
```

O benchmark mede análise e criação dos intervalos, não renderização, rede ou PTY.
O teste Windows usa o Git Bash instalado em Program Files ou LocalAppData, se presente.
