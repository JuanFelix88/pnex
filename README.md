# PNEX

Sem argumentos, `pnex` abre o desktop Tauri. O mesmo executável com `--web` serve a interface no navegador sem abrir uma janela. Os dois modos usam o mesmo terminal xterm.js, prompt, temas, cursor líquido e Terminal Motion.

## Fonte do terminal

No desktop e na web, edite estes campos em `~/pnex-config.json` no computador que executa o PNEX. Reinicie o aplicativo ou o servidor web para aplicar as mudanças.

```json
{
  "fontFamily": "JetBrainsMono NF, monospace",
  "fontSize": 14,
  "fontWeight": 400,
  "fontWeightBold": 700
}
```

Os pesos aceitam inteiros de 1 a 1000. Sem esses campos, o texto normal usa 400 e o negrito usa 700. Se a fonte não oferecer o peso escolhido, o sistema usa uma variante disponível.

## Modo web

Execute no terminal:

```sh
pnex --web
```

No PowerShell, se estiver rodando o executável diretamente e quiser esperar no mesmo console até usar `Ctrl+C`:

```powershell
Start-Process -FilePath .\pnex.exe -ArgumentList '--web' -NoNewWindow -Wait
```

1. Abra `http://localhost:8092` neste computador, ou `http://IP-DO-PC:8092` em outro aparelho da rede. O servidor escuta em `0.0.0.0:8092`.
2. Na primeira aba, informe o token que o PNEX mostra no console. Na primeira execução, o servidor gera o token e o salva em `~/pnex-web.json`. Nas seguintes, reutiliza o mesmo token. O navegador mantém o acesso sem guardar o token em armazenamento acessível a scripts.
3. Cada aba nova abre um terminal independente com o shell e o diretório inicial configurados no PNEX. Quando a conexão cai, o servidor mantém a sessão e os comandos rodando por **5 minutos após detectar a queda**. A mesma aba tenta retomar automaticamente, inclusive após recarregar. Os terminais desconectados contam no limite de quatro. Na barra superior, a única opção é **Theme**.
4. Se a sessão expirar ou o shell sair, clique em **Open New Terminal** para iniciar outro. `Ctrl+C` no console que iniciou o servidor encerra todas as sessões web. O PNEX desktop é independente.

O servidor mantém até 1 MiB da saída mais recente de cada terminal em memória para a reconexão. A tela recarregada pode perder a saída mais antiga; os comandos não são reenviados.
No celular, a barra com Esc, Tab, Ctrl, Alt e setas aparece só quando o teclado virtual do terminal está aberto. Tocar nas teclas da barra mantém o teclado aberto. Toque em Ctrl ou Alt e depois na tecla desejada (por exemplo, Ctrl e C para interromper um comando). O modificador vale só para a próxima tecla. Toque nele novamente para cancelar.

A web usa as configurações visuais do servidor na inicialização. A escolha em **Theme** fica no navegador e é compartilhada entre as abas, sem alterar o desktop.

A versão web inclui a JetBrainsMono NF nos pesos 400 e 700 ([Nerd Fonts 3.4.0](https://github.com/ryanoasis/nerd-fonts/releases/tag/v3.4.0), [licença SIL OFL](public/licenses/JetBrainsMonoNerdFont-OFL.txt)), sem exigir instalação no dispositivo que abre o navegador.

Trate `~/pnex-web.json` como senha: não compartilhe o arquivo. Para trocar o token, pare o servidor, remova esse arquivo e inicie novamente. Em automação, `pnex --web --web-token-stdin` aceita um token de 64 caracteres hexadecimais minúsculos pela entrada padrão só para aquela execução, sem alterar o arquivo. Não passe o segredo na linha de comando.

**Use apenas numa rede confiável.** O terminal executa comandos com as permissões do usuário que iniciou o PNEX. Por padrão, HTTP não criptografa o token nem o tráfego do terminal. Não encaminhe a porta `8092` à internet. Para acesso fora da rede local, use uma rede privada virtual ou um proxy HTTPS autenticado com suporte a WebSocket e que preserve o cabeçalho `Host`.

## Desenvolvimento

- `pnpm install`: instala as dependências da interface.
- `pnpm tauri dev`: inicia o desktop em modo de desenvolvimento.
- Para testar `--web` com um binário de desenvolvimento, rode `pnpm build` antes. O binário carrega `dist/` nesse modo.
- `pnpm tauri build --no-bundle`: gera um executável Release com a interface e as fontes embutidas. No Windows, fica em `src-tauri/target/release/pnex.exe`.
- No Windows, basta distribuir o `pnex.exe`. Para que aplicativos consultem as cores da janela via OSC 10/11, o PNEX inclui o [ConPTY da Microsoft](https://www.nuget.org/packages/Microsoft.Windows.Console.ConPTY/1.25.261218001). Ao abrir o primeiro terminal, ele extrai e verifica `conpty.dll`, `OpenConsole.exe` e a licença em `%LOCALAPPDATA%\pnex\conpty\<versão>\<arquitetura>`, sem download.
- `node --test tests/*.test.mjs`: executa os testes da interface.
- `cargo test --release --manifest-path src-tauri/Cargo.toml --lib`: executa os testes do backend.
