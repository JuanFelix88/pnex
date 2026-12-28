pnex2
Este diretório é uma reescrita completa do projeto irmão [`../pnex`](../pnex) para Tauri, com foco em otimizar o aplicativo.

Enquanto a reescrita estiver em andamento, use `../pnex` como referência efêmera de comportamento, recursos e fluxos — não como base para copiar a arquitetura Electron.

A integração de IA/OpenAI do projeto de referência está explicitamente fora do escopo desta reescrita.

Quando for solicitada uma compilação release, execute `pnpm tauri build --no-bundle` — não `cargo build --release` — para compilar a UI primeiro e incorporá-la ao binário com `custom-protocol`.

O modo `pnex --web` escuta em `0.0.0.0:8092` e não instancia o Tauri desktop. Use uma única interface (`index.html` e `src/main.ts`): defina `isWebUi` no bootstrap pela presença do Tauri, nunca pela largura. Compartilhe xterm, prompt, efeitos, tipografia e temas. Na web, cada aba usa seu WebSocket e só há Theme no topo; a barra de teclas aparece apenas com o teclado virtual do terminal aberto e seus botões não devem tirar o foco do xterm. Não altere o menu nem o transporte de saída compartilhada do desktop.

No servidor web, o PTY pertence à sessão em memória; o WebSocket só se conecta a ela. Aguarde até 5 minutos após detectar a desconexão, conte sessões desconectadas no limite e mantenha a saída limitada. Guarde o ID de retomada em `sessionStorage`, não na URL. Se a sessão acabou, só abra outra por ação explícita do usuário.

Autentique antes de criar o xterm e o PTY web. Retorne apenas a configuração visual e carregue a fonte WOFF2 antes de medir as células. `web.html` contém apenas o formulário de acesso, não uma segunda página. Atualize o `README.md` se o acesso ou os comandos mudarem. Para testar um binário de desenvolvimento com `--web`, gere `dist/` com `pnpm build` primeiro.

Gere o token do modo web na primeira execução e reutilize `~/pnex-web.json`. Mantenha o segredo separado da configuração do desktop e fora das respostas web. `--web-token-stdin` sobrescreve apenas o token da execução sem alterar o arquivo; passe o segredo só pela entrada padrão, nunca na linha de comando.
