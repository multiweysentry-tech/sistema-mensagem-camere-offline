const OPTION_BUTTONS = [
  { id: '1', text: 'Estou verificando' },
  { id: '2', text: 'Preciso de suporte' },
  { id: '3', text: 'Já resolvi' },
  { id: '4', text: 'Não sou responsável' }
];
// Compatibilidade com templates Meta aprovados antes da 4ª opção (3 botões).
const LEGACY_OPTION_BUTTONS = OPTION_BUTTONS.slice(0, 3);
const OPTION_FOOTER = 'Escolha uma opção. PARAR encerra as mensagens.';

module.exports = { OPTION_BUTTONS, LEGACY_OPTION_BUTTONS, OPTION_FOOTER };
