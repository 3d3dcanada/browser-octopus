// The words on a control that say what a press does, in English, French, Spanish, German, Portuguese and Italian.
// All of them are held against plain text: small letters, no accents.
export const plain = s => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').replace(/[’`]/g, "'").toLowerCase().replace(/\s+/g, ' ').trim();

const word = list => new RegExp(`(?<![a-z0-9])(?:${list.join('|')})(?![a-z0-9])`);

// Everyday steps are left out on purpose (Continue, Next, Save, Apply, Add to cart, OK, Close, a dialog's
// plain Cancel): a question on every ordinary click teaches people to press yes.
const CONSEQUENTIAL = word([
  // English: spends or moves money
  'buy', 'purchase', 'place (?:your )?order', 'order now', 'pay', 'checkout', 'check out', 'transfer', 'withdraw', 'donate', 'book now',
  // speaks or publishes for the person
  'send', 'submit', 'post', 'publish', 'reply', 'share',
  // removes something
  'delete', 'remove',
  // gives another app access, or agrees, signs or approves in the person's name ("sign in" and "sign out" are not signing)
  'authori[sz]e', 'allow', 'grant', 'accept', 'agree', 'approve', 'confirm', 'sign(?! ?-? ?(?:in|on|out|off)(?![a-z]))',
  // starts or ends something that bills
  'subscribe', 'unsubscribe', 'sign up',
  'cancel (?:(?:my|your|the|this) )?(?:subscription|order|plan|membership|booking|reservation|account|payment|trial)',
  // French
  'achet(?:er|ez)', 'command(?:er|ez)', 'pay(?:er|ez)', '(?:passer|valider|finaliser) (?:la |ma |votre )?commande', 'regler', 'reserv(?:er|ez)', 'faire un don', 'transferer', 'virer',
  'envoy(?:er|ez)', 'publi(?:er|ez)', 'repond(?:re|ez)', 'partag(?:er|ez)', 'soumettre', 'valid(?:er|ez)',
  'supprim(?:er|ez)', 'retirer', 'effacer(?! (?:les |le |la )?(?:filtres?|recherche|selection))',
  'autoris(?:er|ez)', 'accept(?:er|ez|e)', 'approuver', 'confirm(?:er|ez)', 'signer', "s'abonner", 'abonnez-vous', 'se desabonner', 'resilier', "s'inscrire", 'inscrivez-vous',
  'annuler (?:(?:mon|ma|votre|la|le|l\') ?)?(?:abonnement|commande|reservation|compte|paiement)',
  // Spanish and Portuguese
  'comprar', 'compr[ae] (?:ahora|ya|agora|ja)', 'pagar', '(?:realizar|hacer|tramitar|finalizar|fazer) (?:el |la |o |a )?(?:pedido|compra)', 'encomendar', 'reservar', 'donar', 'doar', 'transferir', 'sacar',
  'enviar', 'publicar', 'postar', 'responder', 'compartir', 'compartilhar', 'partilhar',
  'eliminar', 'borrar(?! (?:los |el )?(?:filtros?|busqueda))', 'quitar(?! (?:los |el )?filtros?)', 'excluir', 'apagar',
  'autorizar', 'permitir', 'aceptar', 'acepto', 'aceitar', 'aceito', 'concordo', 'aprobar', 'aprovar', 'confirmar', 'firmar', 'assinar', 'suscribir(?:se|me)?', 'suscribete', 'inscrever-se', 'darse de baja',
  'cancelar (?:(?:mi|su|tu|la|el|a|o|minha|meu) )?(?:suscripcion|pedido|plan|reserva|cuenta|pago|assinatura|plano|conta|pagamento)',
  // German
  'kaufen', 'bestellen', 'bezahlen', 'jetzt zahlen', '(?:zahlungspflichtig|kostenpflichtig)(?: [a-z]+)?', 'zur kasse', 'buchen', 'reservieren', 'spenden', 'uberweisen',
  'senden', 'absenden', 'abschicken', 'einreichen', 'veroffentlichen', 'antworten', 'teilen',
  'loschen(?! filter)', 'entfernen',
  'autorisieren', 'erlauben', 'zulassen', 'akzeptieren', 'annehmen', 'zustimmen', 'stimme zu', 'einwilligen', 'genehmigen', 'bestatigen', 'unterschreiben', 'unterzeichnen', 'abonnieren', 'registrieren', 'kundigen', 'stornieren',
  // Italian
  'compra', 'acquista(?:re)?', 'ordina(?! per)(?:re)?', 'paga(?:re)?', 'vai alla cassa', 'prenota(?:re)?', 'dona(?:re)?', 'trasferisci', 'preleva(?:re)?',
  'invia(?:re)?', 'pubblica(?:re)?', 'rispondi', 'condividi', 'elimina(?:re)?', 'cancella(?:re)?(?! (?:i )?filtri)', 'rimuovi',
  'autorizza(?:re)?', 'consenti', 'accetta(?:re)?', 'accetto', 'approva(?:re)?', 'conferma(?:re)?', 'firmare', 'firma (?:ora|adesso|il|la)', 'abbonati', 'iscriviti', 'disdici',
  // also English or German nouns, so only when they are the whole name
  '(?<=^)(?:poster|remover|posten|zahlen|firma)(?=$)',
]);

// A cookie banner's "Accept all" or "Allow cookies" is asked on nearly every site and gives no account away.
const SAY_YES = "accept(?:er|ez)?|allow|autoriser|tout accepter|aceptar|aceitar|permitir|akzeptieren|zulassen|erlauben|accetta|consenti";
const COOKIES = new RegExp(`cookie|^(?:(?:${SAY_YES}) (?:all|tout|todo|todas|todos|tudo|tutto|tutti)|tout (?:accepter|autoriser)|alle (?:akzeptieren|zulassen|erlauben))$`);
const YES_WORDS = new RegExp(`(?<![a-z])(?:${SAY_YES})(?![a-z])`, 'g');
export const consequential = name => {
  const n = plain(name);
  return CONSEQUENTIAL.test(n) && !(COOKIES.test(n) && !CONSEQUENTIAL.test(n.replace(YES_WORDS, '')));
};

// Steps through a form that send nothing for good. Not when the form holds a password or a payment card.
const EVERYDAY = new RegExp('^(?:' + [
  'continue', 'next', 'back', 'previous', 'search', 'find', 'filter', 'calculate',
  'continuer', 'suivant', 'retour', 'precedent', 'rechercher', 'recherche', 'filtrer', 'calculer',
  'continuar', 'siguiente', 'atras', 'volver', 'anterior', 'buscar', 'filtrar', 'calcular', 'proximo', 'avancar', 'voltar', 'pesquisar',
  'weiter', 'zuruck', 'suchen?', 'finden', 'filtern', 'berechnen',
  'continua', 'avanti', 'indietro', 'cerca', 'filtra', 'calcola',
].join('|') + ')(?![a-z])');
export const everydayWord = name => EVERYDAY.test(plain(name)) && !consequential(name);

// Buttons that speak, sign up or order in the person's name without a word from the first list: asked every time.
const EACH_TIME = word(['comment', 'tweet', 'invite', 'register', 'create', 'apply', 'order', 'message',
  'commenter', 'inviter', 'creer', 'inscription', 'postuler', 'commande', 'comentar', 'invitar', 'convidar', 'crear', 'criar', 'registrar(?:se)?', 'pedido', 'mensaje', 'mensagem',
  'kommentieren', 'einladen', 'erstellen', 'anmelden', 'bestellung', 'nachricht', 'commenta', 'invita', 'crea', 'registrati', 'ordine', 'messaggio']);
export const eachTime = name => EACH_TIME.test(plain(name));
