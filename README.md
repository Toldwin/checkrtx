# CheckRTX — surveillance RTX 5090 & 5080 Founders Edition

🔗 **Démo en ligne : https://toldwin.github.io/checkrtx/**

Site web qui vérifie **toutes les 20 secondes** si une RTX 5090 FE (et une RTX 5080 FE) est disponible, via le web service NVIDIA :

```
https://api.nvidia.partners/edge/product/search?page=N&limit=12&locale=fr-fr&category=GPU&sorting=fp&gpu=RTX 5090
```

## Principe de détection

- Deux **onglets** : RTX 5090 FE et RTX 5080 FE. Les catalogues des deux GPU sont relevés à chaque cycle (les requêtes tournent en parallèle), quel que soit l'onglet affiché ; l'onglet choisi ne change que l'affichage (il est persisté).
- Toutes les cartes AIB (ASUS, Gigabyte, MSI…) sont vendues **bien au-dessus du prix de la FE** (~8 400 – 10 000 € pour la 5090 ; ~2 000 € et plus pour la 5080).
- La **Founders Edition se repère par son prix < seuil** (par défaut **4 000 €** pour la 5090, **1 500 €** pour la 5080) et/ou par le flag `isFounderEdition` de l'API. Le champ « Seuil FE » édite le seuil de l'onglet affiché.
- Une carte est **disponible** quand au moins un vendeur (LDLC, Materiel.net…) l'affiche `retailers[].isAvailable === true`. ⚠️ Ne pas se fier à `productAvailable` (faux partout) ni à `stock` (souvent 0 même sur des cartes achetables) : ce sont les flags par retailer qui reflètent le shop NVIDIA.
- Quand une FE apparaît **et** qu'un de ses vendeurs l'affiche disponible, le site passe en alerte 🚨 (bandeau, titre d'onglet, bip/s, **popup rouge clignotant**) — l'alarme couvre **les deux** GPU : un bip par seconde si ne serait-ce qu'une des deux FE est en stock.

## Tableau du catalogue

- Nom du produit → lien vers sa **fiche NVIDIA** (`internalLink` → marketplace.nvidia.com), comme les URL qu'on suit à la main sur le shop.
- Colonne « Vendeurs » → chaque retailer disponible devient un **lien d'achat cliquable avec son prix** (`purchaseLink`).

## Pourquoi ça marche (le point "headers navigateur")

L'API NVIDIA est protégée par Akamai : les requêtes envoyées avec curl/Node (empreinte TLS non-navigateur) **time-out sans réponse**. En revanche appelées depuis un vrai navigateur (User-Agent, headers, empreinte TLS JA3/Chrome), elles passent — y compris en cross-origin depuis `http://localhost` (CORS ouverte). D'où l'architecture : **le fetch est fait directement par le navigateur de l'utilisateur**, aucun proxy serveur n'est nécessaire.

- Timeout de 12 s par requête (`AbortController`) → jamais de blocage indefiniment.
- Pagination parcourue page par page (jusqu'à épuisement, garde-fou 30 pages).

## Lancer en local

```powershell
node server.js
# puis ouvrir http://localhost:8080
```

(`server.js` est un serveur statique zéro-dépendance. `index.html` peut aussi être servi par n'importe quoi.)

## Déploiement (GitHub Pages)

Le site est un frontend pur : aucun backend nécessaire, GitHub Pages suffit.

- Dépôt : https://github.com/Toldwin/checkrtx
- Site : **https://toldwin.github.io/checkrtx/** (Pages servies depuis `main:/`)
- Le fetch cross-origin vers l'API NVIDIA fonctionne aussi depuis `*.github.io` (CORS ouverte, empreinte TLS Chrome acceptée par Akamai) — vérifié en conditions réelles.

Mise à jour : pousser sur `main`, Pages se redéploie automatiquement.

## Réglages (barre du haut)

- **Intervalle** : fréquence de vérification (défaut 20 s).
- **Seuil FE** : prix max pour qu'un produit soit considéré comme une FE — s'applique à l'onglet affiché (4000 € par défaut sur 5090, 1500 € sur 5080).
- **Vérifier maintenant** : force un check immédiat.
- **🔊/🔇 Son** : coupe/réactive la sonnerie (persisté en localStorage).

## Onglets GPU

- « 🖥️ RTX 5090 FE » / « 🖥️ RTX 5080 FE » sous l'en-tête : affichent le catalogue et le statut de la cible choisie.
- L'onglet actif est **persisté** (localStorage) ; les deux catalogues restent relevés à chaque cycle.

## Sonnerie

Quand une FE est disponible, **un bip retentit par seconde** (3 notes ascendantes) — ça n'arrive quasiment jamais, mais quand ça arrive, on l'entend. L'alarme :
- démarre au passage en disponible et continue tant que la FE reste en stock ;
- s'arrête dès qu'un check confirme son épuisement (ou sur coupure du mute) ;
- n'est pas coupée par une erreur réseau — réconciliation au check suivant.

L'AudioContext est partagé et résilié (`resume()`) sur première interaction ou au moment du bip (politique d'autoplay de Chrome). Le mute est persisté entre les rechargements (`localStorage`). Les démarrêts/arrêts de l'alarme sont journalisés (🔊/🔇) pour voir toujours son état.

**Réarmement automatique** : un mute hérité (popup fermé une fois, reload…) n'étouffe **pas un nouveau passage en stock** — la transition false → true réarme le son (sauf au premier relevé après un chargement, pour préserver le mute persisté).

## Popup d'alerte FE (rouge clignotant)

Au passage en stock d'une FE (transition false → true, y compris au premier relevé), un **gros popup rouge** s'affiche par-dessus un overlay assombri : nom des GPU concernés, prix « dès », lien d'achat direct chez le vendeur disponible et bouton de fermeture. La carte **clignote jusqu'à la fermeture** (bordure + halo alternent ~une fois par seconde, au rythme du bip ; désactivé avec `prefers-reduced-motion`).

- Fermeture : bouton **« Couper l'alarme et fermer »** ou touche **Escape**.
- Fermer le popup **coupe l'alarme sonore** (mute persisté en localStorage) — réactivable via le bouton 🔊 Son.
- Le popup ne se re-déclenche pas à chaque check : il attend une **nouvelle** transition (FE repassée en épuisement puis remise en stock).

## Changements du catalogue (historique persisté)

- À chaque cycle, le relevé est comparé au **snapshot précédent** de la cible (clé = lien interne produit, sinon SKU) : **ajouts ➕**, **suppressions ➖** et **changements de prix 💰** sont journalisés dans « Changements du catalogue ». Un simple refresh ne génère aucune entrée — seuls les vrais changements comptent.
- L'historique est **persisté en localStorage** (`checkrtx.changes`, 200 dernières entrées) : il survit aux rechargements ; un snapshot par GPU (`checkrtx.snapshots`) permet de comparer avec le dernier relevé connu, **même après fermeture de la page**. Les cartes simulées (bouton de test) sont exclues.
- « Effacer » vide l'historique persisté.

## Bouton de test (pied de page, discret)

- « 🧪 Tester l'alerte » (petit bouton atténué sous le journal) : déclare une FE disponible sur **l'onglet affiché** sans attendre le stock réel — déclenche immédiatement le popup clignotant + l'alarme.
- La simulation survit aux cycles suivants (la carte factice est ré-injectée à chaque relevé) ; recliquer arrête la simulation et réconcilie l'état (bandeau, alarme).

## Fichiers

| Fichier      | Rôle                                        |
|--------------|---------------------------------------------|
| `index.html` | Structure de la page                         |
| `style.css`  | Thème sombre                                  |
| `app.js`     | Polling, détection FE, alertes, UI            |
| `server.js`  | Serveur statique minimal (`node server.js`)  |

## Notes / limites

- L'API peut ponctuellement renvoyer des pages en doublon (SKUs répétés) : sans incidence sur la détection.
- Si l'API change de structure, le champ clé est `searchedProducts.productDetails[]` ; la disponibilité se lit dans `retailers[].isAvailable` (+ `purchaseLink`, `salePrice`), jamais dans `productAvailable`.