# FalaTrace for Linux · x86-64

[Ubuntu 26.04 (.deb)](https://github.com/caiolombello/falatrace/releases/download/v1.0.0/falatrace-1.0.0-ubuntu26.04-amd64.deb) · [Fedora 45 (.rpm)](https://github.com/caiolombello/falatrace/releases/download/v1.0.0/falatrace-1.0.0-fc45.x86_64.rpm) · [Release](https://github.com/caiolombello/falatrace/releases/tag/v1.0.0)

## Instalação

Abra o pacote da sua distribuição com o instalador do sistema. Se preferir o terminal, use o comando correspondente na pasta de download.

- Ubuntu 26.04 com Universe habilitado — `sudo apt install ./falatrace-1.0.0-ubuntu26.04-amd64.deb`
- Fedora 45 — `sudo dnf install ./falatrace-1.0.0-fc45.x86_64.rpm`

Abra **FalaTrace Studio** no menu. O pacote inclui a interface e a CLI. O áudio usa PipeWire com compatibilidade PulseAudio e a sessão do usuário precisa de systemd. Para IA local, instale [whisper.cpp](https://github.com/ggml-org/whisper.cpp) e [Ollama](https://ollama.com/download/linux) separadamente. O assistente verifica a configuração e pede autorização para baixar modelos. A gravação automática vem desligada. [Primeiros passos](QUICKSTART.pt-BR.md)

**Já instalou pelo código?** Termine gravações e processamento antes de atualizar. A versão pessoal em `~/.local` pode continuar tendo precedência no menu e no terminal. Desative os serviços do FalaTrace em Configurações antes da migração. Use `make uninstall-studio` e `make uninstall` no checkout original apenas para remover sua instalação anterior. Confira `command -v falatrace` e abra `/usr/bin/recording-studio` antes de reativar os serviços desejados. Os pacotes não mexem nos seus arquivos pessoais.

## Install

Open the package with your system installer or run the matching command above from Downloads. Launch **FalaTrace Studio** from the desktop menu. The CLI and Studio are included. Use a systemd user session and PipeWire with PulseAudio compatibility. Install whisper.cpp and Ollama separately for local AI. The wizard offers model downloads with consent. Automatic recording starts disabled. [Quickstart](QUICKSTART.md)

If migrating from source, finish active recordings and jobs, then disable FalaTrace services in Settings. Your old launchers in `~/.local` can take precedence. Remove only your previous source installation with `make uninstall-studio` and `make uninstall` from its original checkout. Check `command -v falatrace` and open `/usr/bin/recording-studio` before enabling services again.

## Verificação · Verification

Confira a impressão digital antes de confiar na chave. Check this fingerprint against the release before installing the key. Download the package and its matching `.asc` file from the release.

```sh
curl -fsSLo falatrace.asc https://falatrace.com/linux/falatrace.asc
gpg --show-keys --fingerprint falatrace.asc
# AB7D A480 9F66 C52D 7B36  6844 E7AA 0F1C A1E8 1A98
gpg --dearmor -o falatrace.gpg falatrace.asc
# Ubuntu
gpgv --keyring ./falatrace.gpg falatrace-1.0.0-ubuntu26.04-amd64.deb.asc falatrace-1.0.0-ubuntu26.04-amd64.deb
# Fedora
gpgv --keyring ./falatrace.gpg falatrace-1.0.0-fc45.x86_64.rpm.asc falatrace-1.0.0-fc45.x86_64.rpm
```

## Atualizações opcionais · Optional updates

Para receber as versões novas pelo sistema, use apenas a seção da sua distribuição após conferir a chave. Inspect the downloaded repository configuration before installing it. The standalone packages do not enable them.

### Ubuntu 26.04

```sh
curl -fsSLo falatrace.sources https://falatrace.com/linux/falatrace.sources
cat falatrace.sources
sudo install -Dm644 falatrace.asc /etc/apt/keyrings/falatrace.asc
sudo install -m644 falatrace.sources /etc/apt/sources.list.d/falatrace.sources
sudo apt update
sudo apt install falatrace
```

### Fedora 45

```sh
curl -fsSLo falatrace.repo https://falatrace.com/linux/falatrace.repo
cat falatrace.repo
sudo install -Dm644 falatrace.asc /etc/pki/rpm-gpg/falatrace.asc
sudo install -m644 falatrace.repo /etc/yum.repos.d/falatrace.repo
sudo dnf install falatrace
```

## Remoção · Removal

Stop recording and processing, then disable user services in Settings. Use `sudo apt remove falatrace` or `sudo dnf remove falatrace`. If you opted into updates, remove the matching repository file and key you added above. Personal recordings, notes and configuration stay in your home directory. To go back to [alpha.23](https://github.com/caiolombello/falatrace/releases/tag/v0.2.0-alpha.23), download its package and run `sudo apt install --allow-downgrades ./<package>.deb` or `sudo dnf downgrade ./<package>.rpm`. Your data stays, except recordings you deleted in 1.0.0.

Antes de remover, termine as gravações e tarefas e desative os serviços nas configurações. Remova o pacote com o comando acima e, se tiver optado pelas atualizações, remova também os dois arquivos que instalou para o repositório. Suas gravações, notas e configurações ficam preservadas. Para voltar à alpha.23, baixe o pacote dela e use os comandos de downgrade acima.
