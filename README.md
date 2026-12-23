# Escala IEAD

Aplicativo responsivo para organizar escalas de equipes. Cada organização (Multimídia, Louvor, Recepção…) tem suas próprias pessoas, funções, eventos e escala. A equipe consulta o calendário no celular ou computador; a gestão monta, revisa e publica o mês.

## Rodar localmente

Requer Node.js 20.18 ou mais recente.

1. No Windows, abra `iniciar-app.bat`; ou execute `npm install` e `npm start` nesta pasta.
2. Acesse [http://127.0.0.1:4173](http://127.0.0.1:4173).
3. Entre com o login `admin`. A senha do primeiro acesso aparece na janela do servidor (ou defina `INITIAL_ADMIN_PASSWORD` antes de iniciar). Troque a senha em **Minha conta**.

O app cria `data/store.json` na primeira execução. Esse arquivo é local e ignorado pelo Git. Não há contas nem eventos de demonstração.

## Quem pode o quê

| Perfil | Pode |
|---|---|
| TI | Tudo, em todas as organizações: criar organizações e contas de qualquer nível, inclusive administradores e outros TI |
| Administrador | Adicionar, convidar, editar e remover membros e líderes, editar as funções e montar a escala da própria organização |
| Líder | Convidar membros por link, confirmar pedidos de entrada, montar e publicar a escala, criar e editar as funções da organização e definir o que cada membro faz |
| Membro | Ver a escala publicada e avisar quando não pode servir |

## Pessoas e convites

- **Equipe → Adicionar pessoa** cadastra alguém na hora. Login e senha são opcionais: sem eles, a pessoa entra na escala, mas não acessa o app.
- **Equipe → Convidar por link** gera um link para copiar ou enviar no WhatsApp. Quem abre cria a conta e já entra na organização, com o nível definido no convite. Não há envio nem confirmação de e-mail.
- O convite vale para uma pessoa ou para várias (só membros), vence em 1, 7 ou 30 dias e pode ser cancelado. Sem convite, ninguém cria conta.
- **Equipe → Editar** define o que cada pessoa faz, o nível de acesso e uma nova senha para quem esqueceu.
- Cada pessoa muda o próprio login e senha em **Minha conta**, confirmando a senha atual.
- O nome precisa ter nome e sobrenome. A foto 3x4 é opcional, enviada em **Minha conta**, e só a gestão das organizações da pessoa e o TI veem. Em **Equipe**, tocar no nome abre a ficha.
- Login e nome completo não se repetem (o nome ignora acentos e maiúsculas). Os outros dados da ficha são opcionais e aparecem como “Não informado” quando vazios: função eclesiástica, registro na igreja, batismo, nascimento, naturalidade, estado civil, RG e CPF. Só a própria pessoa, a gestão das organizações dela e o TI veem.
- Quem serve em mais de uma organização pede para entrar em **Minha conta**. Um líder, administrador ou TI confirma em **Equipe → Pedidos para entrar**; antes disso a pessoa não vê a escala.
- Mantenha pelo menos duas contas de TI. Sem e-mail, só outro TI pode redefinir a senha de um TI.

## Como funciona a escala

- Membro, líder, administrador e TI podem ser escalados nas organizações de que fazem parte. Quem não tem função marcada pode ocupar qualquer uma; a sugestão usa essas pessoas só quando falta quem faça a função.
- Um evento cadastrado aparece para toda a organização; os membros veem os nomes só depois de publicar. O mesmo evento não pode ser cadastrado duas vezes.
- Em **Minhas próximas escalas**, a pessoa pede para trocar o dia, até 3 dias antes. A liderança é avisada e escolhe em **Avisos e trocas**; dias em que alguém tem outra escala (inclusive em outra organização) ou avisou que não pode ficam bloqueados. A troca não despublica a escala.
- Cada evento tem uma vaga por função da organização. As funções são editadas em **Organizações**; uma função marcada como equipe separada não combina com outras no cadastro da pessoa.
- Uma pessoa não pode ocupar duas funções no mesmo dia, nem em organizações diferentes. A verificação acontece no servidor.
- A sugestão distribui os serviços por igual e pula quem avisou que não pode servir. O aviso vale até ser cancelado.
- Ao trocar ou remover alguém de uma vaga, o app redistribui as datas seguintes do mês e a escala volta para rascunho até ser publicada de novo.
- **Copiar escala** gera o texto do mês publicado para colar no WhatsApp.
- Cultos de domingo podem ser cadastrados em lote. Novos eventos começam às 18h30, e o horário pode ser alterado.

## Proteção dos dados

- Telefone, dados da ficha e fotos são gravados criptografados (AES-256-GCM, em `vault.js`). A chave sai de `SESSION_SECRET`, que fica só no Vercel. **Não troque nem perca `SESSION_SECRET`: sem ele esses dados não abrem.** Guarde uma cópia em lugar seguro.
- A ficha só sai do servidor quando alguém autorizado a abre. RG e CPF vão mascarados até a pessoa tocar em **Mostrar RG e CPF**.
- O que alguém autorizado vê na tela também aparece nas ferramentas do navegador dessa pessoa; a permissão é sempre conferida no servidor.
- Os cabeçalhos de segurança ficam em `headers.js` e repetidos em `vercel.json`. Senhas novas têm ao menos 8 caracteres e não podem ser óbvias.

## Aparência

- O modo noturno acompanha o aparelho até a pessoa escolher pelo botão de lua/sol. As cores dos dois temas ficam no início de `styles.css`.
- Os ícones são do [Lucide](https://lucide.dev) (licença ISC), embutidos em `index.html`. O favicon e os ícones do app ficam em `icons/`.

## Instalação e notificações

- No primeiro acesso, o app mostra como instalar e ativar as notificações no iPhone, Android ou Windows. O guia também fica em **Minha conta**.
- As notificações chegam com o app fechado: escala publicada, lembretes dos dias de servir, pedidos de entrada e avisos de indisponibilidade. No iPhone, exigem iOS 16.4 e o app adicionado à Tela de Início.
- Lembretes padrão: 4 dias antes às 9h, na véspera às 18h e 3 horas antes do evento (nunca antes das 6h). Cada pessoa muda os seus em **Minha conta → Horários dos lembretes**.
- Quem dispara os lembretes é `.github/workflows/lembretes.yml`, a cada 15 minutos (o GitHub pode atrasar). O agendamento diário de `vercel.json` e a abertura do app servem de reforço, e um lembrete nunca sai duas vezes. O GitHub pausa agendamentos de repositórios públicos após 60 dias sem alterações: reative na aba **Actions**. Se definir `CRON_SECRET` no Vercel, cadastre o mesmo valor em **Settings → Secrets → Actions**. As chaves de envio são criadas sozinhas e ficam no banco. Definir `CRON_SECRET` no Vercel é opcional: restringe o endereço do agendamento.

## Dados e publicação no Vercel

O armazenamento em arquivo serve para uso local. Em Vercel, o app usa PostgreSQL persistente pelo driver serverless da Neon. Crie um banco PostgreSQL pela integração do Marketplace e cadastre as variáveis abaixo em **Project Settings → Environment Variables**:

| Variável | Uso |
|---|---|
| `DATABASE_URL` | URL de conexão PostgreSQL da Neon |
| `SESSION_SECRET` | Segredo aleatório forte para assinar sessões |
| `INITIAL_ADMIN_PASSWORD` | Senha exclusiva para a primeira conta de TI |

Use valores secretos únicos. A conta inicial de produção é `admin`, com a senha de `INITIAL_ADMIN_PASSWORD`, usada só quando o banco está vazio. O `vercel.json` separa a página e os arquivos estáticos da função Node que atende a API.

Ao atualizar de uma versão com dados de demonstração, o app remove as contas e os eventos fictícios na primeira requisição e preserva os reais. Antes disso, guarda uma cópia na tabela `escala_app_backup` (ou em `data/store.backup-v5.json` no uso local).

Depois de criar o repositório no GitHub:

```bash
git init
git add .
git commit -m "first commit"
git branch -M main
git remote add origin https://github.com/Contagiovaneines/Escala-iead.git
git push -u origin main
```

Depois importe o repositório no Vercel, configure as três variáveis acima e faça o deploy. Não envie `.env`, `data/store.json` ou senhas reais para o GitHub.

## Verificação local

```bash
npm run check
npm test
```
