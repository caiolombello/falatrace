# FalaTrace no macOS

Requer macOS 14.2 ou mais novo (é a versão que permite gravar o áudio do sistema); o DMG publicado
requer o 14.4, por causa do Qt e do Bun que ele carrega. Há três formas de instalar. Nenhuma delas precisa de conta de desenvolvedor da Apple.

| Forma | Para quem | O Gatekeeper reclama? | As permissões sobrevivem a atualizações? |
| --- | --- | --- | --- |
| Código-fonte (`make`) | quem desenvolve | não | sim, com a identidade local (veja [Assinatura](#assinatura-e-permissões)) |
| DMG | quem só quer usar | sim, uma vez (veja [Gatekeeper](#gatekeeper)) | no Mac que gerou o DMG com a identidade local, sim; em outros Macs, não testado |
| Homebrew (compila na sua máquina) | quem já usa Homebrew | não | não: o macOS pede de novo depois de cada `brew upgrade` |

Em todas elas, `ffmpeg` e `whisper-cli` continuam vindo do Homebrew:
`brew install ffmpeg whisper-cpp`. Se faltar algum deles, a verificação de configuração do Studio
mostra o que está faltando (FFmpeg, Whisper.cpp ou o modelo do Whisper), e a gravação no macOS falha
com a mensagem `brew install ffmpeg`.

## O que é gravado

Em Configurações › Captura e áudio, ou com `falatrace record start --backend <audio|screen>`:

- **Só áudio** (padrão): microfone e áudio do sistema, em `recording.mka`.
- **Tela e áudio**: o mesmo áudio e a tela, em `recording.mkv`. É gravada a tela inteira em que está a
  janela em uso quando a gravação começa, com tudo o que aparecer nela, inclusive notificações. A
  gravação não muda de tela no meio.

O vídeo é H.264, codificado pelo hardware do Mac, com até 2560×1440 e 30 quadros por segundo. O
perfil **Leve para chamadas** usa até 1280×720 e 15 quadros por segundo. Com a tela parada, o arquivo
quase não cresce.

Se a tela não puder ser gravada, uma gravação iniciada por você é recusada com o motivo. Uma gravação
automática de chamada continua com o áudio e a imagem preta, e o Studio avisa. O mesmo acontece se você
clicar em "Parar de Compartilhar" no meio.

## Código-fonte

Precisa do Xcode Command Line Tools (`xcode-select --install`), do Bun e do Qt 6 do Homebrew
(`brew install bun qtbase qtdeclarative qtmultimedia qtsvg`).

```sh
make install-cli      # ~/.local/bin/falatrace
make install-helper   # ~/.local/share/falatrace/FalaTrace Helper.app (grava microfone, áudio do sistema e tela)
make install-studio   # ~/Applications/FalaTrace.app
```

## DMG

```sh
make dmg          # dist/FalaTrace-<versão>.dmg
make verify-dmg   # monta a imagem só para leitura e confere assinatura, bibliotecas e a CLI
```

Esse DMG é para o Mac que o gerou: ele leva o Qt do Homebrew, compilado para a versão do macOS dessa
máquina. Para outras pessoas, veja [DMG para distribuir](#dmg-para-distribuir).

O `FalaTrace.app` do DMG é autocontido: o Qt vai dentro dele (copiado pelo `macdeployqt`), assim como a CLI e o auxiliar de captura, em `FalaTrace.app/Contents/Helpers/`. Ele não depende de
`~/.local/bin/falatrace` nem do Qt do Homebrew. O DMG tem cerca de 75 a 90 MB, e o app instalado, de 170 a
215 MB.

Para instalar, arraste o `FalaTrace.app` para a pasta Aplicativos e só depois ligue os serviços
(eles guardam o caminho da CLI). Para usar a CLI no terminal:

```sh
mkdir -p ~/.local/bin
ln -sf /Applications/FalaTrace.app/Contents/Helpers/falatrace ~/.local/bin/falatrace
```

### DMG para distribuir

O DMG de uma versão publicada é gerado com os builds oficiais do Qt e do Bun, nas versões exatas de
[`src/macos/bundled.ts`](../src/macos/bundled.ts):

```sh
# Qt oficial (aqtinstall), só os módulos usados
aqt install-qt mac desktop <versão> clang_64 -m qtmultimedia qtshadertools --outputdir ~/Qt
# Bun oficial: github.com/oven-sh/bun/releases, conferido com o SHASUMS256.txt da mesma versão
FALATRACE_QT_DIR=~/Qt/<versão>/macos FALATRACE_BUN=<pasta>/bun make release-dmg
```

O build é assinado ad hoc e falha se alguma destas condições não valer:

- Só há bibliotecas da lista revisada para redistribuição (todas do Qt sob LGPL-3.0). Módulos do Qt
  disponíveis só sob GPL e o FFmpeg do Qt Multimedia ficam fora.
- As versões do Qt e do Bun são as dos textos de licença em
  [`packaging/macos/licenses`](../packaging/macos/licenses). Ao trocar de versão, atualize
  `bundled.ts` e rode `bun scripts/macos-licenses.ts <pasta com as fontes do Qt>`.
- Tudo roda no macOS mínimo declarado, sem referência a pastas da máquina que compilou.

As licenças vão em `FalaTrace.app/Contents/Resources/Licenses`. O `README.txt` de lá diz onde está o
código-fonte do Qt e do Bun e como usar o app com versões modificadas deles.

### Gatekeeper

O DMG não é notarizado: isso exige o Developer ID pago. Na primeira abertura, o macOS bloqueia o app.
Para liberar, use um dos caminhos abaixo:

- **macOS 15 ou mais novo:** tente abrir o app, feche o aviso e vá em Ajustes do Sistema ›
  Privacidade e Segurança › **Abrir Mesmo Assim**.
- **macOS 14:** clique com o botão direito (ou Control-clique) no app › **Abrir** › Abrir.
- **Terminal:** depois de copiar o app para a pasta Aplicativos, rode
  `xattr -dr com.apple.quarantine /Applications/FalaTrace.app`.

Só remova a quarentena de um DMG que você mesmo gerou ou que veio de uma fonte em que você confia.

## Homebrew

A fórmula está em [`packaging/homebrew/falatrace.rb`](../packaging/homebrew/falatrace.rb). Ela
compila tudo na sua máquina, e o que é compilado localmente não recebe quarentena, então o Gatekeeper
não interfere. O Homebrew não instala mais uma fórmula a partir de um arquivo solto; ela precisa
estar em um tap.

Para usar um tap local, sem nada publicado:

```sh
brew tap-new --no-git "$USER/falatrace"
cp packaging/homebrew/falatrace.rb "$(brew --repository "$USER/falatrace")/Formula/"
brew trust --tap "$USER/falatrace"        # quando o Homebrew pedir confiança em taps de terceiros
brew install --HEAD "$USER/falatrace/falatrace"
```

O `--HEAD` compila a branch `main` do GitHub, então só funciona depois que o suporte ao macOS (branch
`feat/macos-support`) for incorporado a ela. Mais tarde, a mesma fórmula pode ir para um repositório
`homebrew-falatrace` no GitHub, em `Formula/falatrace.rb`. A instalação passa a ser
`brew install --HEAD caiolombello/falatrace/falatrace`. Enquanto nenhuma versão publicada tiver
suporte ao macOS, a fórmula só oferece `--HEAD`. Quando houver uma tag, acrescente `url` e `sha256` a
ela.

A fórmula põe o app em `$(brew --prefix)/opt/falatrace/FalaTrace.app`, com a CLI e o auxiliar dentro
dele, e cria `falatrace` no `bin` do Homebrew. Para ver o app no Spotlight:
`ln -sfn "$(brew --prefix)/opt/falatrace/FalaTrace.app" ~/Applications/FalaTrace.app`.

## Assinatura e permissões

O macOS (TCC) guarda as permissões de Microfone, Áudio do Sistema, Gravação de Tela e Calendários pela assinatura do
app. Uma assinatura *ad hoc* (`codesign --sign -`) equivale ao hash do código. Por isso, cada nova
compilação é um app "novo", e as permissões são pedidas de novo.

Para evitar isso de graça, existe uma identidade de assinatura local:

```sh
make signing-identity
```

O script [`scripts/macos-signing-identity.sh`](../scripts/macos-signing-identity.sh) faz o seguinte:

1. Se a identidade "FalaTrace Local Code Signing" já existe, não altera nada.
2. Cria um certificado autoassinado com o `/usr/bin/openssl`, válido por 10 anos e limitado a assinar
   código (EKU `codeSigning`). O trabalho acontece numa pasta temporária, apagada ao sair, e a chave
   nunca é exibida.
3. Importa o certificado e a chave no keychain de login do usuário (`security import`, com acesso
   para o `codesign`).
4. Confia no certificado só para assinar código, só para este usuário
   (`security add-trusted-cert -p codeSign`). O macOS pede a senha de login para confirmar.

A partir daí, `make install-helper`, `make install-studio` e `make dmg` assinam com essa identidade.
Se ela não existir, eles assinam ad hoc. Em ambos os casos, o build informa qual assinatura usou.
Para gerar um DMG para outras pessoas sem a sua identidade local, use
`FALATRACE_CODESIGN_IDENTITY=- make dmg`.
Para escolher outra identidade, use `FALATRACE_CODESIGN_IDENTITY="<nome ou SHA-1>"`. Para forçar a
assinatura ad hoc, use `FALATRACE_CODESIGN_IDENTITY=-`.

As permissões passam a sobreviver às recompilações porque o *designated requirement* do app deixa de
ser o hash do código e passa a ser `identifier "…" and certificate leaf = H"…"`, ou seja, o próprio
certificado. Dá para conferir com:

```sh
codesign -d -r- ~/.local/share/falatrace/"FalaTrace Helper.app"
```

Depois da troca de ad hoc para a identidade local, o macOS pede as permissões uma última vez. Um
certificado novo, por exemplo depois de apagar o antigo, também conta como outra identidade. O
certificado só vale neste Mac e não substitui a notarização.

As permissões ficam em Ajustes do Sistema › Privacidade e Segurança:

- **Microfone**: FalaTrace.
- **Gravação de Tela e Áudio do Sistema › Somente Áudio do Sistema**: FalaTrace.
- **Gravação de Tela e Áudio do Sistema** (a lista de cima): FalaTrace, só se você grava a tela. O
  macOS pode pedir a confirmação dessa permissão de tempos em tempos.
- **Calendários**: FalaTrace, se você usa a agenda.

As notificações ficam à parte, em Ajustes do Sistema › Notificações › FalaTrace. O macOS pede
autorização no primeiro aviso. Com o estilo **Alertas**, os botões ("Abrir no Studio", "Gravar",
"Pular") ficam visíveis até você responder. Com **Faixas**, eles aparecem ao passar o mouse e na
Central de Notificações.

Para pedir as permissões de novo do zero:
`tccutil reset All io.github.caiolombello.falatrace.helper`.

## Abrir ao entrar na sessão

- **Detecção de reuniões:** `falatrace calls install-service` instala um LaunchAgent
  (`~/Library/LaunchAgents/recording-cli.calls.plist`) com `RunAtLoad` e `KeepAlive`. Ele começa
  no login e volta sozinho se terminar. Para remover, use `falatrace calls uninstall-service`.
- **Lembretes antes das reuniões:** `falatrace reminders install-service`, ou "Aplicar os lembretes"
  no Studio, instala `~/Library/LaunchAgents/recording-cli.reminders.plist`. Ele começa no login e
  só volta sozinho depois de uma falha. Com os lembretes desligados, ou sem agenda, ele termina e
  fica parado.
- **Studio:** `falatrace studio autostart on|off|status`. O comando `on` cria
  `~/Library/LaunchAgents/recording-cli.studio-autostart.plist`, que roda
  `open -g -j -a <caminho do FalaTrace.app>` uma vez a cada login. O caminho é o do app encontrado
quando a opção foi ligada: primeiro o app de onde a CLI roda, depois `~/Applications` e
`/Applications`. Com isso, o Studio
  abre oculto e em segundo plano; para mostrá-lo, clique no ícone do Dock. O `on` só grava o arquivo,
  então nada abre na hora. `off` remove o arquivo, e `status` diz se ele existe. A opção "Itens de
  Início" (SMAppService) não é usada porque exige um app assinado com Developer ID.

## Limites conhecidos

- O app não é notarizado, então o Gatekeeper bloqueia o DMG na primeira abertura (veja acima).
- `ffmpeg` e `whisper-cli` não vão dentro do app: é preciso instalá-los pelo Homebrew.
- O DMG é gerado para a arquitetura da máquina que o compila: um build em Apple Silicon produz um
  DMG só para arm64.
- Builds pelo Homebrew são assinados ad hoc, porque o build roda isolado e não vê o seu keychain. Por
  isso, as permissões são pedidas de novo depois de cada atualização.
- O serviço de detecção (`calls install-service`) guarda o caminho da CLI, e o `studio autostart`
  guarda o caminho do app. Se você mover o app, rode esses comandos de novo. Na instalação pelo
  Homebrew, repita `falatrace calls install-service` depois de cada `brew upgrade`, porque a pasta
  da versão anterior deixa de existir.
