// What a search for something on a page means. The words of the page are looked at by find in page-runtime.js.
import { plain } from './words.js';

// The kind of thing asked for ("login link", "search box"). These words are seldom on the page themselves.
const KINDS = {
  button: 'button', buttons: 'button', btn: 'button',
  link: 'link', links: 'link',
  box: 'box', field: 'box', input: 'box', textbox: 'box', textarea: 'box', bar: 'box',
  checkbox: 'check', tickbox: 'check', toggle: 'check', switch: 'check', radio: 'check',
  dropdown: 'choice', select: 'choice', picker: 'choice', combobox: 'choice', list: 'choice',
  heading: 'heading', title: 'heading', headline: 'heading',
  tab: 'tab', icon: 'icon', logo: 'icon', control: 'any', element: 'any',
};
// Words that only join the others.
const FILLER = new Set('a an the to for of on in at by with and or that this these those my your our its is are where which page please go goes'.split(' '));

// Different words for the same thing. The first of each line is how it is most often written.
const SAME = [
  ['log in', 'login', 'sign in', 'signin', 'log on', 'logon', 'connexion', 'se connecter'],
  ['log out', 'logout', 'sign out', 'signout', 'log off', 'deconnexion'],
  ['sign up', 'signup', 'register', 'create account', 'create an account', 'join', 'inscription'],
  ['cart', 'shopping cart', 'basket', 'shopping basket', 'shopping bag', 'bag', 'trolley', 'panier'],
  ['add to cart', 'add to basket', 'add to bag', 'put in basket', 'put in cart', 'put in bag', 'ajouter au panier', 'in den warenkorb', 'anadir al carrito', 'aggiungi al carrello'],
  ['checkout', 'check out'],
  ['search', 'find', 'look up', 'query', 'rechercher', 'recherche', 'magnifier'],
  ['next', 'next page', 'more', 'older', 'load more', 'show more', 'suivant'],
  ['previous', 'previous page', 'prev', 'newer', 'precedent'],
  ['close', 'dismiss', 'fermer', '×', '✕'],
  ['delete', 'remove', 'trash', 'supprimer'],
  ['settings', 'preferences', 'options', 'gear', 'parametres'],
  ['account', 'profile', 'compte'],
  ['menu', 'hamburger', 'navigation'],
  ['buy', 'purchase', 'order now', 'acheter'],
  ['send', 'submit', 'envoyer'],
  ['email', 'e-mail', 'email address', 'courriel', 'mail'],
  ['phone', 'phone number', 'telephone', 'mobile', 'tel'],
  ['postcode', 'post code', 'postal code', 'zip', 'zip code', 'code postal'],
  ['first name', 'given name', 'prenom'],
  ['last name', 'surname', 'family name'],
  ['username', 'user name', 'user id'],
  ['password', 'passcode', 'mot de passe'],
  ['quantity', 'qty'],
  ['upload', 'attach', 'choose file', 'browse'],
  ['shipping', 'delivery', 'livraison'],
  ['terms', 'terms of service', 'terms of use', 'terms and conditions'],
  ['privacy', 'privacy policy'],
  ['contact', 'contact us'],
  ['about', 'about us'],
  ['faq', 'frequently asked questions'],
  ['edit', 'modify', 'modifier'],
  ['share', 'partager'],
  ['image', 'picture', 'photo'],
  ['language', 'langue'],
  ['english', 'anglais'], ['french', 'francais'], ['spanish', 'espanol'], ['german', 'deutsch'], ['italian', 'italiano'], ['portuguese', 'portugues'],
];
const PHRASES = SAME.flatMap(line => line.map(p => [plain(p).split(' '), line])).sort((a, b) => b[0].length - a[0].length);

/**
 * A search in plain words, taken apart: { words, terms, kind }.
 * words: every word as given, for text that holds them all.
 * terms: one list per idea, the asked wording first, then others that mean the same.
 * kind: the sort of thing asked for, or null.
 */
export function parseQuery(query) {
  const words = plain(query).replace(/["'“”‘’]/g, ' ').split(/\s+/).filter(Boolean);
  const terms = [];
  let kind = null;
  for (let i = 0; i < words.length;) {
    const hit = PHRASES.find(([p]) => p.every((w, k) => words[i + k] === w));
    if (hit) {
      const said = hit[0].join(' ');
      terms.push([said, ...hit[1].map(plain).filter(p => p !== said)]);
      i += hit[0].length;
      continue;
    }
    const w = words[i++];
    if (KINDS[w] && words.length > 1) kind ??= KINDS[w];
    else if (!FILLER.has(w) || words.length === 1) terms.push([w]);
  }
  // "heading about reproduction" is not about an About page.
  if (terms.length > 1) terms.splice(0, terms.length, ...terms.filter(t => t[0] !== 'about'));
  return { words, terms, kind: kind === 'any' ? null : kind };
}

const FULL = 15, NEAR = 6, TEXTS = 8;
/** The answer to a search from what each frame found: [{ full, near, texts }], with full and near as [score, line]. */
export function searchAnswer(query, found, kind) {
  // Far behind the best one means it only shares a word with it somewhere.
  const by = k => found.flatMap(f => f[k]).sort((a, b) => b[0] - a[0]).filter((x, i, l) => x[0] >= l[0][0] * 0.6).map(x => x[1]);
  const full = by('full');
  // Somebody who asked for a button does not want the paragraph that mentions it as well.
  const texts = kind && kind !== 'heading' && full.length ? [] : found.flatMap(f => f.texts);
  const lines = [...full.slice(0, FULL), ...texts.slice(0, TEXTS)];
  const more = full.length + texts.length - lines.length;
  if (lines.length) return lines.join('\n') + (more ? `\n(${more} more match; add a word to narrow it)` : '');
  const near = by('near').slice(0, NEAR);
  if (near.length) return `Nothing holds all of "${query}". Closest:\n${near.join('\n')}`;
  return `Nothing on the page matches "${query}". Try fewer words or read_page.`;
}
