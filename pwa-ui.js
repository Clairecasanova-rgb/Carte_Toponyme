/* ============================================================
   PWA UI — Toponymie Corse
   ============================================================
   Composants client injectes dans chaque carte HTML:
   - Badge online/offline (haut-droite)
   - Modal "Preparer pour hors-ligne" (pre-cache de tuiles)
   - Modal "Gerer le cache" (stats + vider)
   - Queue IndexedDB pour les editions offline + sync auto au retour
   ============================================================ */

(function() {
    'use strict';
    if (window._pwaUiLoaded) return;
    window._pwaUiLoaded = true;

    (function _depuisMaPosition() {
        // Sur le terrain, la question est « c'est a combien d'ici, et en combien
        // de temps ». On ajoute la distance a vol d'oiseau depuis la derniere
        // position connue, le denivele entre les deux, et le temps de marche
        // estime. Aucune demande de position n'est faite d'office : on se sert
        // de celles que l'application obtient deja, et sinon l'utilisateur
        // declenche le calcul d'un appui.
        var R = 6371008.8;
        var position = null;          // { lat, lon, t }

        function rad(d) { return d * Math.PI / 180; }
        function distance(a, b) {
            var dlat = rad(b.lat - a.lat), dlon = rad(b.lon - a.lon);
            var s = Math.sin(dlat / 2) * Math.sin(dlat / 2)
                + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dlon / 2) * Math.sin(dlon / 2);
            return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
        }
        function formaterDistance(m) {
            return m >= 1000 ? (m / 1000).toFixed(2).replace('.', ',') + ' km' : Math.round(m) + ' m';
        }
        function formaterDuree(sec) {
            if (!sec || sec < 60) return '< 1 min';
            var mn = Math.round(sec / 60);
            if (mn < 60) return mn + ' min';
            var h = Math.floor(mn / 60), r = mn % 60;
            return h + ' h' + (r ? ' ' + (r < 10 ? '0' + r : r) : '');
        }

        // ---- itineraire pieton reel (Geoplateforme IGN, BD TOPO) -------------
        // Un vol d'oiseau sous-estime lourdement une marche en relief : sur un
        // trajet teste depuis Corte, 4,1 km de vol pour 6,54 km de chemin.
        var ROUTES = {};              // cache par couple de coordonnees
        function itineraire(depart, cible) {
            var cle = depart.lat.toFixed(5) + ',' + depart.lon.toFixed(5) + '>'
                    + cible.lat.toFixed(5) + ',' + cible.lon.toFixed(5);
            if (ROUTES[cle]) return Promise.resolve(ROUTES[cle]);
            var u = 'https://data.geopf.fr/navigation/itineraire'
                  + '?resource=bdtopo-pgr&profile=pedestrian&optimization=shortest'
                  + '&start=' + depart.lon + ',' + depart.lat
                  + '&end=' + cible.lon + ',' + cible.lat
                  + '&geometryFormat=geojson';
            return fetch(u).then(function(r) {
                if (!r.ok) throw new Error('itineraire ' + r.status);
                return r.json();
            }).then(function(j) {
                var m = Number(j.distance);
                if (!isFinite(m) || m <= 0) throw new Error('itineraire vide');
                var pts = [];
                try {
                    var g = j.geometry;
                    if (g && g.type === 'LineString') pts = g.coordinates;
                    else if (g && g.type === 'MultiLineString') {
                        for (var i = 0; i < g.coordinates.length; i++) {
                            pts = pts.concat(g.coordinates[i]);
                        }
                    }
                } catch (e) {}
                ROUTES[cle] = { m: m, pts: pts, sec: Number(j.duration) || 0 };
                return ROUTES[cle];
            });
        }
        // Temps de marche par Tobler le long du chemin. Le chemin compte des
        // centaines de sommets : on echantillonne pour ne pas inonder
        // l'altimetrie, puis on remet le total a l'echelle de la vraie longueur
        // (l'echantillonnage coupe les virages et raccourcit la somme).
        function dureeChemin(pts, mReel) {
            if (!pts || pts.length < 2 || typeof window.getAltitudesBatch !== 'function') {
                return Promise.resolve(null);
            }
            // Densite proportionnelle a la longueur : un point tous les ~120 m.
            // A 60 points fixes, un chemin de 15 km n'etait echantillonne que
            // tous les 256 m, ce qui lisse le relief et sous-estime la montee.
            var maxi = Math.round((mReel || 0) / 120);
            if (maxi < 20) maxi = 20;
            if (maxi > 150) maxi = 150;      // getAltitudesBatch decoupe par 50
            var ech;
            if (pts.length <= maxi) ech = pts.slice();
            else {
                ech = [];
                var pas = (pts.length - 1) / (maxi - 1);
                for (var i = 0; i < maxi; i++) ech.push(pts[Math.round(i * pas)]);
            }
            return window.getAltitudesBatch(ech.map(function(c) {
                return { lat: c[1], lon: c[0] };
            })).then(function(table) {
                var zs = [];
                for (var i = 0; i < ech.length; i++) {
                    var z = table[ech[i][1] + ',' + ech[i][0]];
                    if (typeof z !== 'number') return null;
                    zs.push(z);
                }
                var t = 0, somme = 0, monte = 0;
                for (var k = 1; k < ech.length; k++) {
                    var a = { lat: ech[k - 1][1], lon: ech[k - 1][0] };
                    var b = { lat: ech[k][1], lon: ech[k][0] };
                    var dx = distance(a, b);
                    if (!dx) continue;
                    var dz = zs[k] - zs[k - 1];
                    if (dz > 0) monte += dz;
                    var v = 6 * Math.exp(-3.5 * Math.abs(dz / dx + 0.05));   // km/h
                    if (v < 0.3) v = 0.3;
                    t += (dx / 1000) / v;                                    // heures
                    somme += dx;
                }
                if (!somme) return null;
                var echelle = (mReel > 0) ? (mReel / somme) : 1;
                return { sec: Math.round(t * 3600 * echelle), monte: Math.round(monte) };
            }, function() { return null; });
        }
        function retenir(p) {
            if (!p || !p.coords) return;
            position = { lat: p.coords.latitude, lon: p.coords.longitude, t: Date.now() };
        }
        // On se greffe sur les demandes de position de l'application : chaque
        // point obtenu sert aussi a nous, sans consommation supplementaire.
        try {
            var geo = navigator.geolocation;
            if (geo && !geo._suivi) {
                geo._suivi = true;
                var origGet = geo.getCurrentPosition.bind(geo);
                geo.getCurrentPosition = function(ok, err, opt) {
                    return origGet(function(p) { retenir(p); if (ok) ok(p); }, err, opt);
                };
                var origWatch = geo.watchPosition.bind(geo);
                geo.watchPosition = function(ok, err, opt) {
                    return origWatch(function(p) { retenir(p); if (ok) ok(p); }, err, opt);
                };
            }
        } catch (e) {}

        function centre(g) {
            if (!g || !g.coordinates) return null;
            try {
                if (g.type === 'Point') return { lat: g.coordinates[1], lon: g.coordinates[0] };
                var plat = g.type === 'Polygon' ? g.coordinates[0]
                    : (g.type === 'LineString' ? g.coordinates
                    : (g.type === 'MultiPolygon' ? g.coordinates[0][0] : null));
                if (!plat || !plat.length) return null;
                var sx = 0, sy = 0;
                for (var i = 0; i < plat.length; i++) { sx += plat[i][0]; sy += plat[i][1]; }
                return { lat: sy / plat.length, lon: sx / plat.length };
            } catch (e) { return null; }
        }
        function elementParId(id) {
            var d = window.customFeaturesData || [];
            for (var i = 0; i < d.length; i++) if (String(d[i].id) === String(id)) return d[i];
            return null;
        }
        // Temps de marche par la fonction de Tobler, sur la pente moyenne.
        function duree(m, dz) {
            if (!m) return 0;
            var v = 6 * Math.exp(-3.5 * Math.abs((dz || 0) / m + 0.05));
            if (v < 0.3) v = 0.3;
            return Math.round((m / 1000) / v * 3600);
        }
        function texte(cible, alt) {
            var m = distance(position, cible);
            var lignes = formaterDistance(m) + ' a vol d\'oiseau';
            if (typeof alt === 'number' && typeof position.z === 'number') {
                var dz = Math.round(alt - position.z);
                lignes += ' · ' + (dz >= 0 ? '+' : '') + dz + ' m · environ '
                    + formaterDuree(duree(m, dz));
            } else {
                lignes += ' · environ ' + formaterDuree(duree(m, 0));
            }
            return lignes;
        }
        function altitudes(cible, suite) {
            // Une seule requete pour les deux points : le denivele est ce qui
            // change le plus le temps de marche.
            if (typeof window.getAltitudesBatch !== 'function') { suite(null); return; }
            window.getAltitudesBatch([
                { lat: position.lat, lon: position.lon },
                { lat: cible.lat, lon: cible.lon }
            ]).then(function(table) {
                var zMoi = table[position.lat + ',' + position.lon];
                var zCible = table[cible.lat + ',' + cible.lon];
                if (typeof zMoi === 'number') position.z = zMoi;
                suite(typeof zCible === 'number' ? zCible : null);
            }, function() { suite(null); });
        }
        function remplir(el, cible) {
            // Le vol d'oiseau s'affiche tout de suite : il ne coute rien et evite
            // un champ vide pendant que le service d'itineraire repond.
            el.removeAttribute('data-pwa-pied');
            el.textContent = texte(cible, null);
            altitudes(cible, function(z) {
                if (z === null) return;
                if (el.getAttribute('data-pwa-pied')) return;   // le chemin a pris la main
                el.textContent = texte(cible, z);
            });
            if (!position) return;
            var volOiseau = formaterDistance(distance(position, cible));
            itineraire(position, cible).then(function(rt) {
                el.setAttribute('data-pwa-pied', '1');
                el.textContent = formaterDistance(rt.m) + ' a pied';
                return dureeChemin(rt.pts, rt.m).then(function(pf) {
                    var s = formaterDistance(rt.m) + ' a pied';
                    if (pf) {
                        s += ' · +' + pf.monte + ' m · environ ' + formaterDuree(pf.sec);
                    } else if (rt.sec) {
                        // Repli : la vitesse pieton du service, sans la pente.
                        s += ' · environ ' + formaterDuree(Math.round(rt.sec));
                    }
                    el.textContent = s;
                    el.title = 'Itineraire pieton IGN (BD TOPO), temps par la fonction '
                             + 'de Tobler sur le profil du chemin. A vol d\'oiseau : '
                             + volOiseau + '.';
                });
            }).catch(function() {
                // Hors ligne ou service muet : l'estimation a vol d'oiseau reste,
                // et l'infobulle dit que ce n'est pas une distance de marche.
                el.title = 'Distance a vol d\'oiseau : itineraire pieton indisponible.';
            });
        }
        function demander(el, cible) {
            el.textContent = 'Localisation…';
            if (!navigator.geolocation) { el.textContent = 'Position indisponible'; return; }
            navigator.geolocation.getCurrentPosition(function(p) {
                retenir(p);
                remplir(el, cible);
            }, function() {
                el.textContent = 'Position refusee';
            }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
        }
        function poser(racine, cible, classe) {
            if (!racine || racine.querySelector('.' + classe)) return;
            var d = document.createElement('div');
            d.className = classe + ' pwaDepuisMoi';
            if (position && Date.now() - position.t < 15 * 60 * 1000) {
                remplir(d, cible);
            } else {
                d.textContent = 'Distance depuis ma position';
                d.classList.add('pwaDepuisMoiAppel');
                d.onclick = function(ev) { ev.stopPropagation(); demander(d, cible); };
            }
            return d;
        }
        function bulle() {
            var b = document.querySelector('.leaflet-popup-content [id^="popup-"]');
            if (!b || b.querySelector('.pwaDistanceBulle')) return;
            var f = elementParId(b.id.replace('popup-', ''));
            if (!f) return;
            var c = centre(f.geometry);
            if (!c) return;
            var d = poser(b, c, 'pwaDistanceBulle');
            if (d) b.insertBefore(d, b.lastElementChild);
        }
        function fiche() {
            var corps = document.getElementById('modernDetailBody');
            if (!corps || corps.querySelector('.pwaDistanceFiche')) return;
            var titre = document.getElementById('modernDetailTitle');
            var nom = titre ? (titre.textContent || '').trim() : '';
            if (!nom) return;
            var liste = window.customFeaturesData || [];
            var f = null;
            for (var i = 0; i < liste.length; i++) {
                if ((liste[i].name || '').trim() === nom) { f = liste[i]; break; }
            }
            if (!f) return;
            var c = centre(f.geometry);
            if (!c) return;
            var grille = corps.querySelector('.detail-section .detail-grid');
            if (!grille) return;
            var champ = document.createElement('div');
            champ.className = 'detail-field pwaDistanceFiche';
            var etiquette = document.createElement('label');
            etiquette.textContent = 'Depuis ma position';
            var valeur = poser(champ, c, 'value');
            if (!valeur) return;
            champ.appendChild(etiquette);
            champ.appendChild(valeur);
            grille.appendChild(champ);
        }
        function passe() { try { bulle(); } catch (e) {} try { fiche(); } catch (e) {} }
        function brancher() {
            passe();
            [document.getElementById('modernDetailPanel'), document.body].forEach(function(c) {
                if (!c || c._distanceObserve) return;
                c._distanceObserve = true;
                var minuteur = null;
                try {
                    new MutationObserver(function() {
                        clearTimeout(minuteur);
                        minuteur = setTimeout(passe, 200);
                    }).observe(c, { childList: true, subtree: true });
                } catch (e) {}
            });
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { brancher(); setTimeout(brancher, 2500); });
        } else {
            brancher();
            setTimeout(brancher, 2500);
        }
    })();


    (function _indexCategoriesFiable() {
        // La carte range les couches par categorie en s'appuyant sur la POSITION
        // dans deux tableaux : les elements d'un cote, les couches de l'autre.
        // Or un element sans couche possible (geometrie MultiLineString ou
        // absente) n'ajoute rien au second : tout ce qui suit se retrouve alors
        // decale d'un cran, range sous une categorie qui n'est pas la sienne.
        // Masquer une categorie fait donc disparaitre le trace d'une autre, et
        // la case de sa vraie categorie ne le ramene pas. On reconstruit l'index
        // a partir de l'identifiant porte par chaque couche, qui ne ment pas.
        function categorie(f) {
            var c = (f && f.category) || 'Autre';
            if (c === 'nouvelle_parcelle') return 'Nouvelle Parcelle';
            if (c === 'point_remarquable') return 'Point remarquable';
            return c;
        }
        function reconstruire() {
            var g = window.savedCustomItems;
            var d = window.customFeaturesData;
            if (!g || !g.getLayers || !d || !d.length) return false;
            var couches = g.getLayers();
            if (!couches.length) return false;
            var parId = {};
            d.forEach(function(f) { parId[String(f.id)] = f; });

            var index = {}, mal = 0;
            var ancien = window._customCategoryLayers || {};
            couches.forEach(function(l) {
                var f = parId[String(l.featureId)];
                if (!f) return;
                var cat = categorie(f);
                if (l._customCategory && l._customCategory !== cat) mal++;
                l._customCategory = cat;
                (index[cat] = index[cat] || []).push(l);
            });
            // Les couches retirees de la carte par un filtre ne sont plus dans le
            // groupe : on les reprend de l'ancien index pour ne pas les perdre.
            Object.keys(ancien).forEach(function(cat) {
                (ancien[cat] || []).forEach(function(l) {
                    if (couches.indexOf(l) >= 0) return;
                    var f = parId[String(l.featureId)];
                    var vraie = f ? categorie(f) : cat;
                    if (f && l._customCategory && l._customCategory !== vraie) mal++;
                    if (f) l._customCategory = vraie;
                    (index[vraie] = index[vraie] || []).push(l);
                });
            });
            if (!Object.keys(index).length) return false;
            window._customCategoryLayers = index;
            var etats = window._customCategoryVisible || {};
            Object.keys(index).forEach(function(cat) {
                if (etats[cat] === undefined) etats[cat] = true;
            });
            window._customCategoryVisible = etats;
            window._customCategoryNames = Object.keys(index).sort();
            if (mal) {
                // Une couche mal rangee a pu etre retiree de la carte a tort :
                // on remet en place tout ce que sa categorie declare visible.
                Object.keys(index).forEach(function(cat) {
                    if (etats[cat] === false) return;
                    index[cat].forEach(function(l) {
                        if (g.hasLayer && !g.hasLayer(l)) g.addLayer(l);
                    });
                });
                if (typeof window.rebuildModernLayerUI === 'function') {
                    try { window.rebuildModernLayerUI(); } catch (e) {}
                }
            }
            return true;
        }
        var essais = 0;
        var minuteur = setInterval(function() {
            essais++;
            if (reconstruire() || essais > 40) clearInterval(minuteur);
        }, 800);
        // Apres chaque rechargement des elements, l'index est refait par la
        // carte : on repasse derriere.
        function suivreChargement() {
            if (typeof window.loadCustomFeatures !== 'function') return;
            if (window.loadCustomFeatures._indexFiable) return;
            var origine = window.loadCustomFeatures;
            var enveloppe = function() {
                var r = origine.apply(this, arguments);
                Promise.resolve(r).then(function() { setTimeout(reconstruire, 600); },
                                        function() {});
                return r;
            };
            enveloppe._indexFiable = true;
            window.loadCustomFeatures = enveloppe;
        }
        suivreChargement();
        setTimeout(suivreChargement, 3000);
    })();


    (function _triEtExportGpx() {
        // Deux manques de la liste des elements : on ne peut pas choisir son
        // ordre, et rien ne sort vers un GPS. Les deux se posent dans la barre
        // d'outils de l'onglet Elements.
        var CLE_TRI = 'pwaTriElements';

        function lireTri() {
            try { return localStorage.getItem(CLE_TRI) || 'recents'; } catch (e) { return 'recents'; }
        }
        function ecrireTri(v) {
            try { localStorage.setItem(CLE_TRI, v); } catch (e) {}
        }
        function trier(liste) {
            var mode = lireTri();
            var texte = function(x) { return String(x || '').toLocaleLowerCase('fr'); };
            if (mode === 'nom') {
                liste.sort(function(a, b) { return texte(a.name).localeCompare(texte(b.name), 'fr'); });
            } else if (mode === 'categorie') {
                liste.sort(function(a, b) {
                    var c = texte(a.category).localeCompare(texte(b.category), 'fr');
                    return c !== 0 ? c : texte(a.name).localeCompare(texte(b.name), 'fr');
                });
            } else {
                // Les plus recents d'abord. created_at n'est pas charge par la
                // carte : l'identifiant, croissant, fait foi.
                liste.sort(function(a, b) { return (b.id || 0) - (a.id || 0); });
            }
            return liste;
        }
        function appliquer() {
            if (!window.customFeaturesData) return;
            trier(window.customFeaturesData);
            if (typeof window.refreshCustomFeaturesList === 'function') {
                try { window.refreshCustomFeaturesList(); } catch (e) {}
            }
        }

        // --- GPX -----------------------------------------------------------
        function echapper(t) {
            return String(t == null ? '' : t)
                .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;');
        }
        function sommets(g) {
            if (!g || !g.coordinates) return null;
            if (g.type === 'LineString') return g.coordinates;
            if (g.type === 'MultiLineString') return g.coordinates[0];
            if (g.type === 'Polygon') return g.coordinates[0];
            if (g.type === 'MultiPolygon') return g.coordinates[0][0];
            return null;
        }
        function gpx(elements) {
            var l = ['<?xml version="1.0" encoding="UTF-8"?>',
                '<gpx version="1.1" creator="Carte des toponymes corses"'
                + ' xmlns="http://www.topografix.com/GPX/1/1">',
                '<metadata><name>Elements de la carte</name><time>'
                + new Date().toISOString() + '</time></metadata>'];
            elements.forEach(function(f) {
                var g = f.geometry;
                if (!g) return;
                var nom = echapper(f.name || ('Element ' + f.id));
                var desc = echapper([f.category, f.description, f.auteur].filter(Boolean).join(' - '));
                if (g.type === 'Point') {
                    l.push('<wpt lat="' + g.coordinates[1] + '" lon="' + g.coordinates[0] + '">'
                        + '<name>' + nom + '</name>'
                        + (desc ? '<desc>' + desc + '</desc>' : '') + '</wpt>');
                    return;
                }
                var pts = sommets(g);
                if (!pts || pts.length < 2) return;
                l.push('<trk><name>' + nom + '</name>'
                    + (desc ? '<desc>' + desc + '</desc>' : '') + '<trkseg>');
                pts.forEach(function(c) {
                    l.push('<trkpt lat="' + c[1] + '" lon="' + c[0] + '"></trkpt>');
                });
                l.push('</trkseg></trk>');
            });
            l.push('</gpx>');
            return l.join('\n');
        }
        function elementsAffiches() {
            // Ce que la liste montre reellement, filtres compris.
            var ids = [].slice.call(document.querySelectorAll('#customFeaturesList .custom-feature-item'))
                .map(function(e) { return e.getAttribute('data-id'); })
                .filter(Boolean);
            var tous = window.customFeaturesData || [];
            if (!ids.length) return tous.slice();
            var parId = {};
            tous.forEach(function(f) { parId[String(f.id)] = f; });
            return ids.map(function(i) { return parId[i]; }).filter(Boolean);
        }
        function telecharger(nomFichier, contenu) {
            try {
                var blob = new Blob([contenu], { type: 'application/gpx+xml' });
                var url = URL.createObjectURL(blob);
                var a = document.createElement('a');
                a.href = url;
                a.download = nomFichier;
                document.body.appendChild(a);
                a.click();
                setTimeout(function() {
                    if (a.parentNode) a.parentNode.removeChild(a);
                    URL.revokeObjectURL(url);
                }, 2000);
                return true;
            } catch (e) { return false; }
        }
        function exporter() {
            var elements = elementsAffiches();
            if (!elements.length) {
                if (typeof showToast === 'function') showToast('Aucun element a exporter');
                return;
            }
            var ok = telecharger('toponymes-' + new Date().toISOString().slice(0, 10) + '.gpx', gpx(elements));
            if (typeof showToast === 'function') {
                showToast(ok ? (elements.length + ' element(s) exportes en GPX')
                             : 'Export impossible sur cet appareil');
            }
        }

        // --- Pose dans la barre d'outils ------------------------------------
        function poser(essai) {
            var barre = document.getElementById('customFeaturesToolbar');
            if (!barre) {
                if ((essai || 0) < 60) setTimeout(function() { poser((essai || 0) + 1); }, 500);
                return;
            }
            if (barre.querySelector('.pwaTri')) return;
            var actions = barre.lastElementChild || barre;

            var sel = document.createElement('select');
            sel.className = 'pwaTri';
            sel.title = 'Ordre de la liste';
            [['recents', 'Recents'], ['nom', 'Nom'], ['categorie', 'Categorie']].forEach(function(o) {
                var opt = document.createElement('option');
                opt.value = o[0];
                opt.textContent = o[1];
                sel.appendChild(opt);
            });
            sel.value = lireTri();
            sel.onchange = function() { ecrireTri(sel.value); appliquer(); };
            actions.insertBefore(sel, actions.firstChild);

            var b = document.createElement('button');
            b.className = 'btn-cf-action pwaGpx';
            b.type = 'button';
            b.textContent = 'GPX';
            b.title = 'Exporter les elements affiches vers un GPS (GPX)';
            b.onclick = function(ev) { ev.stopPropagation(); exporter(); };
            actions.appendChild(b);

            // Le tri doit survivre aux reconstructions de la liste.
            if (typeof window.refreshCustomFeaturesList === 'function'
                && !window.refreshCustomFeaturesList._triPose) {
                var origine = window.refreshCustomFeaturesList;
                var enveloppe = function() {
                    if (window.customFeaturesData) trier(window.customFeaturesData);
                    return origine.apply(this, arguments);
                };
                enveloppe._triPose = true;
                window.refreshCustomFeaturesList = enveloppe;
            }
            appliquer();
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { poser(0); });
        } else {
            poser(0);
        }
    })();


    (function _mesuresDesTraces() {
        // Une ligne sert a tracer un chemin : sans sa longueur, elle ne dit pas
        // grand-chose. On ajoute la longueur dans la bulle, et dans la fiche la
        // longueur, le denivele cumule et les altitudes extremes, relevees le
        // long du trace sur l'altimetrie IGN.
        var R = 6371008.8;   // rayon terrestre moyen, en metres

        function rad(d) { return d * Math.PI / 180; }
        function distance(a, b) {
            var dlat = rad(b[1] - a[1]), dlon = rad(b[0] - a[0]);
            var s = Math.sin(dlat / 2) * Math.sin(dlat / 2)
                + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dlon / 2) * Math.sin(dlon / 2);
            return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
        }
        function sommets(g) {
            if (!g || !g.coordinates) return null;
            if (g.type === 'LineString') return g.coordinates;
            if (g.type === 'MultiLineString') return g.coordinates[0];
            if (g.type === 'Polygon') return g.coordinates[0];
            if (g.type === 'MultiPolygon') return g.coordinates[0][0];
            return null;
        }
        function longueur(g) {
            var pts = sommets(g);
            if (!pts || pts.length < 2) return 0;
            var t = 0;
            for (var i = 1; i < pts.length; i++) t += distance(pts[i - 1], pts[i]);
            return t;
        }
        function surface(g) {
            // Aire geodesique (formule de Girard sur la sphere), suffisante a
            // l'echelle d'une parcelle : l'erreur reste bien sous le metre carre.
            var pts = sommets(g);
            if (!pts || pts.length < 4) return 0;
            var t = 0;
            for (var i = 0; i < pts.length - 1; i++) {
                var a = pts[i], b = pts[i + 1];
                t += rad(b[0] - a[0]) * (2 + Math.sin(rad(a[1])) + Math.sin(rad(b[1])));
            }
            return Math.abs(t * R * R / 2);
        }
        function formaterDuree(sec) {
            if (!sec || sec < 60) return '< 1 min';
            var m = Math.round(sec / 60);
            if (m < 60) return m + ' min';
            var h = Math.floor(m / 60);
            var r = m % 60;
            return h + ' h' + (r ? ' ' + (r < 10 ? '0' + r : r) : '');
        }
        function formaterSurface(m2) {
            if (!m2) return '';
            if (m2 >= 10000) return (m2 / 10000).toFixed(2).replace('.', ',') + ' ha';
            return Math.round(m2) + ' m2';
        }
        function formater(m) {
            if (!m) return '';
            return m >= 1000 ? (m / 1000).toFixed(2).replace('.', ',') + ' km'
                             : Math.round(m) + ' m';
        }
        // Un trace peut compter des centaines de sommets : on echantillonne a
        // pas regulier pour interroger l'altimetrie sans l'inonder.
        function echantillon(g, maxi) {
            var pts = sommets(g);
            if (!pts || pts.length < 2) return [];
            if (pts.length <= maxi) return pts.slice();
            var pas = (pts.length - 1) / (maxi - 1), out = [];
            for (var i = 0; i < maxi; i++) out.push(pts[Math.round(i * pas)]);
            return out;
        }
        function profil(g) {
            var pts = echantillon(g, 40);
            if (pts.length < 2 || typeof window.getAltitudesBatch !== 'function') {
                return Promise.resolve(null);
            }
            var liste = pts.map(function(c) { return { lat: c[1], lon: c[0] }; });
            return window.getAltitudesBatch(liste).then(function(table) {
                var zs = [];
                for (var i = 0; i < liste.length; i++) {
                    var z = table[liste[i].lat + ',' + liste[i].lon];
                    if (typeof z === 'number') zs.push(z);
                }
                if (zs.length < 2) return null;
                var monte = 0, descend = 0;
                for (var j = 1; j < zs.length; j++) {
                    var d = zs[j] - zs[j - 1];
                    if (d > 0) monte += d; else descend -= d;
                }
                // Temps de marche par la fonction de Tobler :
                //   v = 6 . exp(-3,5 . |pente + 0,05|) km/h
                // La pente compte dans les deux sens, l'aller et le retour
                // different donc. C'est une estimation sur terrain praticable,
                // sans facteur de difficulte (maquis, eboulis, portage).
                function marche(sens) {
                    var t = 0;
                    for (var k = 1; k < zs.length; k++) {
                        var a = pts[k - 1], b = pts[k];
                        var dx = distance(a, b);
                        if (!dx) continue;
                        var dz = (zs[k] - zs[k - 1]) * sens;
                        var v = 6 * Math.exp(-3.5 * Math.abs(dz / dx + 0.05));   // km/h
                        if (v < 0.3) v = 0.3;
                        t += (dx / 1000) / v;                                    // heures
                    }
                    return Math.round(t * 3600);                                 // secondes
                }
                return { monte: Math.round(monte), descend: Math.round(descend),
                         mini: Math.round(Math.min.apply(null, zs)),
                         maxi: Math.round(Math.max.apply(null, zs)),
                         aller: marche(1), retour: marche(-1) };
            }, function() { return null; });
        }
        function elementParId(id) {
            var d = window.customFeaturesData || [];
            for (var i = 0; i < d.length; i++) if (String(d[i].id) === String(id)) return d[i];
            return null;
        }
        function estTrace(g) {
            return !!g && (g.type === 'LineString' || g.type === 'MultiLineString'
                || g.type === 'Polygon' || g.type === 'MultiPolygon');
        }

        // --- Bulle : la longueur, sobrement --------------------------------
        function bulle() {
            var d = document.querySelector('.leaflet-popup-content [id^="popup-"]');
            if (!d || d.querySelector('.pwaLongueur')) return;
            var f = elementParId(d.id.replace('popup-', ''));
            if (!f || !estTrace(f.geometry)) return;
            var m = longueur(f.geometry);
            if (!m) return;
            var ferme = (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon');
            var b = document.createElement('div');
            b.className = 'pwaLongueur';
            b.textContent = ferme
                ? ('Surface : ' + formaterSurface(surface(f.geometry)) + ' · perimetre ' + formater(m))
                : ('Longueur : ' + formater(m));
            var actions = d.lastElementChild;
            d.insertBefore(b, actions);
        }

        // --- Fiche : longueur, denivele, altitudes extremes ------------------
        function champ(titre, valeur, id) {
            return '<div class="detail-field"><label>' + titre + '</label><div class="value"'
                + (id ? ' id="' + id + '"' : '') + '>' + valeur + '</div></div>';
        }
        var _attente = 0;
        function fiche() {
            var corps = document.getElementById('modernDetailBody');
            if (!corps || corps.querySelector('.pwaMesureTrace')) return;
            var titre = document.getElementById('modernDetailTitle');
            var nom = titre ? (titre.textContent || '').trim() : '';
            if (!nom) return;
            var d = window.customFeaturesData || [];
            var f = null;
            for (var i = 0; i < d.length; i++) {
                if ((d[i].name || '').trim() === nom && estTrace(d[i].geometry)) { f = d[i]; break; }
            }
            if (!f) return;
            var grille = corps.querySelector('.detail-section .detail-grid');
            if (!grille) return;
            // Les coordonnees sont posees par un autre passage : on attend
            // qu'elles soient la pour que les mesures viennent apres, plutot
            // que de s'intercaler au milieu.
            if (!corps.querySelector('[id^="pwaFicheAlt"]')) {
                _attente = (_attente || 0) + 1;
                if (_attente < 20) return;
            }
            var m = longueur(f.geometry);
            var ferme = (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon');
            var idProfil = 'pwaProfil' + f.id;
            grille.insertAdjacentHTML('beforeend',
                (ferme ? champ('Surface', formaterSurface(surface(f.geometry)), '') : '')
                + '<div class="detail-field pwaMesureTrace"><label>'
                + (ferme ? 'Perimetre' : 'Longueur') + '</label><div class="value">'
                + formater(m) + '</div></div>'
                + champ('Denivele', '…', idProfil));
            profil(f.geometry).then(function(p) {
                var e = document.getElementById(idProfil);
                if (!e) return;
                if (!p) { e.textContent = 'non disponible'; return; }
                e.textContent = '+' + p.monte + ' m / -' + p.descend + ' m';
                var grilleFiche = e.parentNode && e.parentNode.parentNode;
                if (!grilleFiche) return;
                var champAlt = document.createElement('div');
                champAlt.className = 'detail-field pwaMesureTrace';
                champAlt.innerHTML = '<label>Altitudes</label><div class="value">'
                    + p.mini + ' - ' + p.maxi + ' m</div>';
                grilleFiche.appendChild(champAlt);
                if (!ferme && p.aller) {
                    var champT = document.createElement('div');
                    champT.className = 'detail-field pwaMesureTrace';
                    champT.title = 'Fonction de Tobler, sur le profil IGN echantillonne.'
                        + ' Terrain praticable, sans facteur de difficulte.';
                    champT.innerHTML = '<label>Marche (aller / retour)</label><div class="value">'
                        + formaterDuree(p.aller) + ' / ' + formaterDuree(p.retour) + '</div>';
                    grilleFiche.appendChild(champT);
                }
            });
        }

        function passe() { try { bulle(); } catch (e) {} try { fiche(); } catch (e) {} }
        function brancher() {
            passe();
            var cibles = [document.getElementById('modernDetailPanel'), document.body];
            for (var i = 0; i < cibles.length; i++) {
                var c = cibles[i];
                if (!c || c._mesureObserve) continue;
                c._mesureObserve = true;
                var minuteur = null;
                try {
                    new MutationObserver(function() {
                        clearTimeout(minuteur);
                        minuteur = setTimeout(passe, 150);
                    }).observe(c, { childList: true, subtree: true });
                } catch (e) {}
            }
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { brancher(); setTimeout(brancher, 2500); });
        } else {
            brancher();
            setTimeout(brancher, 2500);
        }
    })();


    (function _photosResumeVisionneuse() {
        // Dans la fenetre resume, une photo ouvrait l'image brute dans un nouvel
        // onglet (window.open) : on quittait l'application, et en mode installe
        // le navigateur peut simplement refuser. La fiche, elle, a une vraie
        // visionneuse. On branche les deux sur la meme.
        function urlsValides(images) {
            var urls = [];
            for (var i = 0; i < images.length; i++) {
                var u = images[i].getAttribute('src');
                if (!u || u.indexOf('data:') === 0) continue;
                if (urls.indexOf(u) < 0) urls.push(u);
            }
            return urls;
        }
        function brancher() {
            var zone = document.getElementById('detailPhotos');
            if (!zone) return;
            var images = zone.querySelectorAll('img');
            if (!images.length) return;
            var urls = urlsValides(images);
            if (!urls.length) return;
            for (var i = 0; i < images.length; i++) {
                var img = images[i];
                if (img._visionneuse) continue;
                img._visionneuse = true;
                img.style.cursor = 'zoom-in';
                (function(el, rang) {
                    el.onclick = function(ev) {
                        if (ev) ev.stopPropagation();
                        var u = el.getAttribute('src');
                        var idx = urls.indexOf(u);
                        if (idx < 0) idx = rang;
                        if (typeof window.openPhotoLightbox === 'function') {
                            window.openPhotoLightbox(urls, idx);
                        } else {
                            window.open(u, '_blank');   // repli
                        }
                    };
                })(img, i);
            }
        }
        function suivre() {
            brancher();
            var m = document.getElementById('detailCustomModal');
            if (!m || m._photosObserve) return;
            m._photosObserve = true;
            var minuteur = null;
            try {
                new MutationObserver(function() {
                    clearTimeout(minuteur);
                    minuteur = setTimeout(brancher, 100);
                }).observe(m, { childList: true, subtree: true });
            } catch (e) {}
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { suivre(); setTimeout(suivre, 2500); });
        } else {
            suivre();
            setTimeout(suivre, 2500);
        }
    })();


    (function _couleursDepart() {
        // L'ecran de lancement (splash Android) et l'ecran de chargement de la
        // carte etaient aux couleurs de l'ancien theme sombre : fond #18191a,
        // barre olive. Le manifeste est corrige plus bas ; ici on reprend le
        // <meta theme-color> de la page et le style du chargeur, tous deux
        // ecrits en dur dans le HTML des cartes deja publiees. Pose en style
        // en ligne : il s'applique tout de suite, sans attendre la feuille.
        try {
            var m = document.querySelector('meta[name="theme-color"]');
            if (!m) {
                m = document.createElement('meta');
                m.setAttribute('name', 'theme-color');
                (document.head || document.documentElement).appendChild(m);
            }
            m.setAttribute('content', '#b8744a');
        } catch (e) {}
        // L'icone de l'application en tete de l'ecran de chargement : elle
        // dit tout de suite ou l'on est, la ou il n'y avait qu'une barre.
        function poserIcone(cible) {
            // Le service worker (et le generateur) posent deja une icone de
            // classe loader-icone : sans cette verification, on en affichait deux.
            if (!cible) return;
            if (cible.querySelector('.pwaIconeChargement, .loader-icone, img')) return;
            var img = document.createElement('img');
            img.className = 'pwaIconeChargement';
            img.src = 'icon-192.png';
            img.alt = '';
            img.width = 72;
            img.height = 72;
            img.style.cssText = 'width:72px;height:72px;border-radius:16px;display:block;'
                + 'box-shadow:0 2px 12px rgba(38,35,48,.14);margin-bottom:2px';
            // Carte servie depuis un sous-dossier ou icone absente : on
            // retire l'image plutot que d'afficher un cadre casse.
            img.onerror = function() { if (img.parentNode) img.parentNode.removeChild(img); };
            cible.insertBefore(img, cible.firstChild);
        }
        poserIcone(document.getElementById('modernLoader'));
        try {
            new MutationObserver(function() {
                poserIcone(document.getElementById('modernLoader'));
                poserIcone(document.getElementById('pwaVoileDepart'));
            }).observe(document.documentElement, { childList: true, subtree: true });
        } catch (e) {}
        try {
            if (!document.getElementById('pwaChargeurClair')) {
                var st = document.createElement('style');
                st.id = 'pwaChargeurClair';
                st.textContent =
                    '#modernLoader{background:#eef0f0!important}'
                    + '#modernLoader .loader-bar{background:#e0e4e3!important}'
                    + '#modernLoader .loader-bar::after{background:#b8744a!important}'
                    + '#modernLoader .loader-text{color:#6a4638!important;'
                    + 'font-family:Archivo,"Segoe UI",system-ui,sans-serif!important;'
                    + 'text-transform:none!important;letter-spacing:.02em!important}';
                (document.head || document.documentElement).appendChild(st);
            }
        } catch (e) {}
    })();


    (function _tiretsSimples() {
        // Les libelles de l'application separaient leurs elements par un tiret
        // long. On s'en tient au tiret simple. Seuls les libelles fabriques par
        // l'application sont repris : jamais une description ou un nom saisis,
        // qui restent tels qu'ils ont ete ecrits.
        var LIBELLES = [
            '#modernDetailCommune',
            '#modernDetailPanel .detail-section-title',
            '#detailCustomModal .detail-section-title',
            '.nap-nongeref-label',
            '.hypotheses-header'
        ];
        function passe() {
            for (var i = 0; i < LIBELLES.length; i++) {
                var lot = document.querySelectorAll(LIBELLES[i]);
                for (var j = 0; j < lot.length; j++) {
                    var e = lot[j];
                    // Un seul noeud de texte : on evite de casser une structure
                    // interne (etiquettes, liens) en reecrivant tout le contenu.
                    for (var k = 0; k < e.childNodes.length; k++) {
                        var n = e.childNodes[k];
                        if (n.nodeType === 3 && n.nodeValue.indexOf('—') >= 0) {
                            n.nodeValue = n.nodeValue.replace(/\s*—\s*/g, ' - ');
                        }
                    }
                }
            }
        }
        function brancher() {
            passe();
            ['modernDetailPanel', 'detailCustomModal'].forEach(function(id) {
                var c = document.getElementById(id);
                if (!c || c._tiretsObserve) return;
                c._tiretsObserve = true;
                var minuteur = null;
                try {
                    new MutationObserver(function() {
                        clearTimeout(minuteur);
                        minuteur = setTimeout(passe, 120);
                    }).observe(c, { childList: true, subtree: true, characterData: true });
                } catch (e) {}
            });
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { brancher(); setTimeout(brancher, 2500); });
        } else {
            brancher();
            setTimeout(brancher, 2500);
        }
    })();


    (function _typeSelonGeometrie() {
        // Des elements importes portent feature_type 'point' ou 'line' la ou le
        // reste du code attend 'marker' ou 'polyline'. Or tout ce qui n'etait ni
        // 'marker' ni 'polygon' etait range en ligne : un point s'annoncait donc
        // "Ligne" dans sa fiche et portait l'icone [L] dans la liste. On se fie
        // a la geometrie, qui fait foi.
        function canonique(f) {
            var g = f && f.geometry && f.geometry.type;
            if (g === 'Point' || g === 'MultiPoint') return 'marker';
            if (g === 'Polygon' || g === 'MultiPolygon') return 'polygon';
            if (g === 'LineString' || g === 'MultiLineString') return 'polyline';
            var t = f && f.feature_type;
            if (t === 'point') return 'marker';
            if (t === 'line' || t === 'ligne') return 'polyline';
            return null;
        }
        function passe() {
            var d = window.customFeaturesData;
            if (!d || !d.length) return;
            var corriges = 0;
            for (var i = 0; i < d.length; i++) {
                var c = canonique(d[i]);
                if (c && d[i].feature_type !== c) { d[i].feature_type = c; corriges++; }
            }
            // On ne redessine la liste que si quelque chose a change, pour ne pas
            // faire sauter le defilement a chaque passage.
            if (corriges && typeof window.refreshCustomFeaturesList === 'function') {
                try { window.refreshCustomFeaturesList(); } catch (e) {}
            }
        }
        passe();
        var debut = Date.now();
        var minuteur = setInterval(function() {
            passe();
            if (Date.now() - debut > 30000) clearInterval(minuteur);
        }, 1000);
    })();


    (function _chargementPlusDoux() {
        // Mesure du chargement d'une carte publiee (59 Mo) sur mobile :
        //   0 - 2,9 s   ecran blanc, le fichier est encore en cours d'analyse ;
        //   2,9 - 3,6 s ecran de chargement de la carte ;
        //   4,8 s       le controle des calques surgit ;
        //   6,2 s       les badges et le bouton raster surgissent a leur tour.
        // D'ou l'impression d'elements qui apparaissent par a-coups. On couvre
        // le blanc du debut, puis on fait arriver ensemble les commandes
        // tardives plutot qu'en trois vagues.

        // --- 1. Voile immediat, le temps que la carte pose le sien ----------
        var voile = null;
        function chargeurVisible() {
            var m = document.getElementById('modernLoader');
            if (!m) return false;
            var cs = getComputedStyle(m);
            return cs.display !== 'none' && cs.opacity !== '0';
        }
        function poserVoile() {
            if (chargeurVisible()) return;                        // deja couvert
            if (document.getElementById('pwaVoileDepart')) return;
            // Sur une carte de 59 Mo, document.body n'existe qu'au bout de
            // trois secondes : on se pose donc sur <html>, disponible tout de
            // suite, et le voile est retire des que la carte prend le relais.
            voile = document.createElement('div');
            voile.id = 'pwaVoileDepart';
            voile.style.cssText = 'position:fixed;inset:0;z-index:100002;background:#eef0f0;'
                + 'display:flex;align-items:center;justify-content:center;flex-direction:column;'
                + 'gap:14px;transition:opacity .35s ease;';
            voile.innerHTML =
                '<img class="pwaIconeChargement" src="icon-192.png" alt="" width="72" height="72" '
                + 'style="width:72px;height:72px;border-radius:16px;display:block;'
                + 'box-shadow:0 2px 12px rgba(38,35,48,.14)" '
                + 'onerror="this.remove()">'
                + '<div style="font:500 13px/1.3 system-ui,-apple-system,sans-serif;color:#6a4638;'
                + 'letter-spacing:.02em">Chargement de la carte</div>'
                + '<div style="width:120px;height:3px;border-radius:2px;background:#e0e4e3;overflow:hidden">'
                + '<div style="width:40%;height:100%;background:#b8744a;'
                + 'animation:pwaVoileGlisse 1.1s ease-in-out infinite"></div></div>'
                + '<style>@keyframes pwaVoileGlisse{from{transform:translateX(-110%)}'
                + 'to{transform:translateX(320%)}}</style>';
            (document.body || document.documentElement).appendChild(voile);
        }
        function retirerVoile() {
            var v = document.getElementById('pwaVoileDepart');
            if (!v) return;
            v.style.opacity = '0';
            setTimeout(function() { if (v.parentNode) v.parentNode.removeChild(v); }, 400);
        }
        poserVoile();
        // Passage de relais des que la carte affiche son propre ecran de
        // chargement ; sinon au chargement complet ; et garde-fou dans tous les
        // cas, pour qu'un voile ne puisse jamais rester coince.
        try {
            new MutationObserver(function() {
                if (document.getElementById('modernLoader')) retirerVoile();
            }).observe(document.documentElement, { childList: true, subtree: true });
        } catch (e) {}
        window.addEventListener('load', function() { setTimeout(retirerVoile, 500); });
        setTimeout(retirerVoile, 15000);

        // --- 2. Arrivee groupee des commandes tardives ----------------------
        var TARDIFS = ['.modern-layer-control', '#rasterMgrBtn', '#pwaPosBtn', '#pwaStatusBadge'];
        var racine = document.documentElement;
        racine.classList.add('pwaArriveeEnCours');
        var debut = Date.now();
        var minuteur = setInterval(function() {
            var pretes = 0;
            for (var i = 0; i < TARDIFS.length; i++) {
                var e = document.querySelector(TARDIFS[i]);
                if (e && e.getBoundingClientRect().width > 0) pretes++;
            }
            // Toutes en place, ou delai de garde : certaines cartes n'ont ni
            // raster ni badges.
            if (pretes === TARDIFS.length || Date.now() - debut > 9000) {
                clearInterval(minuteur);
                racine.classList.remove('pwaArriveeEnCours');
            }
        }, 150);
    })();


    (function _ouvertureSansSaccade() {
        // Au chargement, la carte ouvre le panneau d'office ("Panneau toujours
        // ouvert au chargement"), puis closeMobileUI le referme au premier
        // contact avec la carte. Sur mobile, on voyait donc le panneau
        // apparaitre, la loupe disparaitre, les badges se poser au milieu de
        // l'ecran, puis tout se replacer. On laisse le panneau ferme : l'ecran
        // s'ouvre sur la carte, et chaque element parait une seule fois, a sa
        // place definitive.
        function petitEcran() {
            return Math.min(screen.width, screen.height) <= 820 || window.innerWidth <= 768;
        }
        var interaction = false;
        function marquer() { interaction = true; }
        ['pointerdown', 'keydown', 'touchstart'].forEach(function(e) {
            document.addEventListener(e, marquer, { capture: true, passive: true });
        });
        function replier() {
            if (!petitEcran()) { document.documentElement.classList.remove('pwaDepartPanneau'); return; }
            if (interaction) { document.documentElement.classList.remove('pwaDepartPanneau'); return; }
            var sc = document.getElementById('searchContainer');
            if (!sc || sc.classList.contains('collapsed')) return;
            sc.classList.add('collapsed');
            var pt = document.getElementById('panelToggle');
            if (pt) pt.classList.add('active');
            // Le service worker tient le panneau ferme des la premiere image ;
            // maintenant qu'il l'est pour de bon, on lui rend la main.
            document.documentElement.classList.remove('pwaDepartPanneau');
        }
        // Quelques passages suffisent : le seul a rouvrir le panneau pendant ce
        // laps de temps est le script de la carte, a 180 ms environ.
        [0, 250, 600, 1200, 2500].forEach(function(d) { setTimeout(replier, d); });
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', replier);
        }
    })();


    (function _poigneeFiches() {
        // Les deux fiches savent deja passer en plein ecran (classe
        // detail-expanded), mais leur bouton est masque sur mobile. On leur pose
        // la meme poignee que le panneau : tirer vers le haut agrandit, vers le
        // bas reduit puis referme, un simple appui bascule.
        function petitEcran() {
            return Math.min(screen.width, screen.height) <= 820 || window.innerWidth <= 768;
        }
        function clic(id) {
            var b = document.getElementById(id);
            if (b) { b.click(); return true; }
            return false;
        }
        function poser(cible, reglages) {
            if (!cible) return false;
            var deja = cible.firstElementChild;
            if (deja && deja.classList && deja.classList.contains('pwaPoignee')) return true;
            var h = document.createElement('div');
            h.className = 'pwaPoignee pwaPoigneeFiche';
            h.setAttribute('role', 'button');
            h.setAttribute('tabindex', '0');
            h.title = 'Tirer pour agrandir ou reduire';
            h.setAttribute('aria-label', 'Tirer pour agrandir ou reduire la fiche');
            h.innerHTML = '<span class="pwaPoigneeBarre"></span>';
            cible.insertBefore(h, cible.firstChild);

            var depart = null, bouge = false;
            h.addEventListener('pointerdown', function(e) {
                depart = e.clientY;
                bouge = false;
                try { h.setPointerCapture(e.pointerId); } catch (err) {}
            });
            h.addEventListener('pointermove', function(e) {
                if (depart !== null && Math.abs(e.clientY - depart) > 8) bouge = true;
            });
            h.addEventListener('pointerup', function(e) {
                if (depart === null) return;
                var dy = e.clientY - depart;
                depart = null;
                if (!bouge) { reglages.basculer(); return; }
                if (dy < -40) { if (!reglages.plein()) reglages.basculer(); return; }
                if (dy > 40) {
                    if (reglages.plein()) reglages.basculer();
                    else reglages.fermer();
                }
            });
            h.addEventListener('pointercancel', function() { depart = null; });
            h.addEventListener('keydown', function(e) {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); reglages.basculer(); }
            });
            return true;
        }
        function brancher(essai) {
            var fiche = document.getElementById('modernDetailPanel');
            var resume = document.getElementById('detailCustomModalContent');
            var pose = 0;
            if (fiche && poser(fiche, {
                plein: function() { return fiche.classList.contains('detail-expanded'); },
                basculer: function() {
                    if (clic('btnModernDetailExpand')) return;
                    fiche.classList.toggle('detail-expanded');
                },
                fermer: function() {
                    if (typeof window.closeModernDetail === 'function') window.closeModernDetail();
                    else fiche.classList.remove('open');
                }
            })) pose++;
            if (resume && poser(resume, {
                plein: function() { return resume.classList.contains('detail-expanded'); },
                basculer: function() {
                    if (clic('btnDetailExpand')) return;
                    resume.classList.toggle('detail-expanded');
                },
                fermer: function() {
                    if (typeof window.closeDetailModal === 'function') window.closeDetailModal();
                }
            })) pose++;
            if (pose < 2 && (essai || 0) < 60) setTimeout(function() { brancher((essai || 0) + 1); }, 500);
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { brancher(0); });
        } else {
            brancher(0);
        }
    })();


    (function _pasDeClavierSurCommune() {
        // Choisir une commune redonnait le focus au champ de recherche : sur
        // mobile, le clavier remontait aussitot et recouvrait les resultats
        // qu'on venait justement de demander. Le champ reste donc au repos ;
        // il suffit de le toucher pour ecrire.
        function tactile() {
            try {
                if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
            } catch (e) {}
            return Math.min(screen.width, screen.height) <= 820 || window.innerWidth <= 768;
        }
        var dernierClicPastille = 0;
        function brancher(essai) {
            var chips = document.getElementById('modernCommuneChips');
            var champ = document.getElementById('searchInput');
            if (!chips || !champ) {
                if ((essai || 0) < 60) setTimeout(function() { brancher((essai || 0) + 1); }, 500);
                return;
            }
            if (chips._clavierBride) return;
            chips._clavierBride = true;
            // En phase de capture : on passe avant le gestionnaire d'origine.
            chips.addEventListener('click', function() { dernierClicPastille = Date.now(); }, true);
            chips.addEventListener('pointerdown', function() { dernierClicPastille = Date.now(); }, true);
            champ.addEventListener('focus', function() {
                if (!tactile()) return;
                if (Date.now() - dernierClicPastille > 700) return;   // focus voulu par l'utilisateur
                var self = this;
                self.blur();
                // Certains navigateurs redonnent le focus juste apres : on
                // repasse une fois, sans insister au-dela.
                setTimeout(function() {
                    if (document.activeElement === self && Date.now() - dernierClicPastille < 900) self.blur();
                }, 60);
            });
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { brancher(0); });
        } else {
            brancher(0);
        }
    })();


    (function _liensCliquables() {
        // Les adresses saisies dans une description restaient du texte brut.
        // On les transforme en liens, en travaillant sur les NOEUDS DE TEXTE
        // deja rendus : rien n'est reinterprete en HTML, donc une description
        // ne peut pas injecter de balise.
        var MOTIF = /https?:\/\/[^\s<>"'()\[\]]+/g;
        var SAUTER = { A: 1, SCRIPT: 1, STYLE: 1, TEXTAREA: 1, INPUT: 1, BUTTON: 1, SELECT: 1 };

        function abreger(u) {
            if (u.length <= 48) return u;
            try {
                var a = document.createElement('a');
                a.href = u;
                var court = a.hostname.replace(/^www\./, '') + a.pathname;
                if (court.length > 42) court = court.slice(0, 41) + '…';
                return court;
            } catch (e) {
                return u.slice(0, 45) + '…';
            }
        }
        function lier(racine) {
            if (!racine || !racine.ownerDocument) return;
            var noeuds = [];
            var it = racine.ownerDocument.createTreeWalker(racine, NodeFilter.SHOW_TEXT, null);
            var n;
            while ((n = it.nextNode())) {
                if (!n.nodeValue || n.nodeValue.indexOf('http') < 0) continue;
                var p = n.parentNode, saute = false;
                while (p && p !== racine) {
                    if (SAUTER[p.nodeName]) { saute = true; break; }
                    p = p.parentNode;
                }
                if (!saute) noeuds.push(n);
            }
            for (var i = 0; i < noeuds.length; i++) {
                var nd = noeuds[i], txt = nd.nodeValue;
                var frag = document.createDocumentFragment(), dernier = 0, m;
                MOTIF.lastIndex = 0;
                while ((m = MOTIF.exec(txt)) !== null) {
                    // La ponctuation finale appartient a la phrase, pas a l'adresse.
                    var u = m[0].replace(/[.,;:!?]+$/, '');
                    if (m.index > dernier) {
                        frag.appendChild(document.createTextNode(txt.slice(dernier, m.index)));
                    }
                    var a = document.createElement('a');
                    a.href = u;
                    a.target = '_blank';
                    a.rel = 'noopener noreferrer';
                    a.className = 'pwaLien';
                    a.title = u;
                    a.textContent = abreger(u);
                    frag.appendChild(a);
                    dernier = m.index + u.length;
                }
                if (dernier === 0) continue;
                if (dernier < txt.length) frag.appendChild(document.createTextNode(txt.slice(dernier)));
                if (nd.parentNode) nd.parentNode.replaceChild(frag, nd);
            }
        }
        function passe() {
            // La bulle tronque la description a 60 caracteres : y poser un lien
            // donnerait une adresse coupee, donc on s'en tient aux vues completes.
            lier(document.getElementById('modernDetailBody'));
            lier(document.getElementById('detailCustomModal'));
        }
        function brancher() {
            passe();
            ['modernDetailPanel', 'detailCustomModal'].forEach(function(id) {
                var c = document.getElementById(id);
                if (!c || c._liensObserve) return;
                c._liensObserve = true;
                var minuteur = null;
                try {
                    new MutationObserver(function() {
                        clearTimeout(minuteur);
                        minuteur = setTimeout(passe, 150);
                    }).observe(c, { childList: true, subtree: true });
                } catch (e) {}
            });
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { brancher(); setTimeout(brancher, 2500); });
        } else {
            brancher();
            setTimeout(brancher, 2500);
        }
    })();


    (function _feuilleElements() {
        // Le panneau s'ouvrait a 50 % de l'ecran, dont 131 px de chrome : 285 px
        // utiles pour un formulaire qui en fait 903. Le plein ecran existait deja
        // (#btnExpandPanel, classe panel-expanded) mais il fallait le trouver.
        // On ajoute donc une poignee qui se tire au doigt, et le passage
        // automatique en grand quand on saisit un element.
        function petitEcran() {
            return Math.min(screen.width, screen.height) <= 820 || window.innerWidth <= 768;
        }
        function panneau() { return document.getElementById('searchContainer'); }
        function plein() {
            var p = panneau();
            return !!p && p.classList.contains('panel-expanded');
        }
        function replie() {
            var p = panneau();
            return !!p && p.classList.contains('collapsed');
        }
        function basculerPlein() {
            // On passe par le bouton d'origine : il tient a jour son libelle,
            // son titre et la classe posee sur le body.
            var b = document.getElementById('btnExpandPanel');
            if (b) { b.click(); return true; }
            var p = panneau();
            if (!p) return false;
            p.classList.toggle('panel-expanded');
            document.body.classList.toggle('panel-is-expanded');
            return true;
        }
        function agrandir() { if (!plein()) basculerPlein(); }
        function reduire() { if (plein()) basculerPlein(); }
        function fermer() {
            var p = panneau();
            if (!p) return;
            var b = document.getElementById('btnCollapsePanel');
            if (b) b.click(); else p.classList.add('collapsed');
        }

        // --- Poignee -------------------------------------------------------
        function poserPoignee() {
            var p = panneau();
            if (!p || p.querySelector('.pwaPoignee')) return;
            var h = document.createElement('div');
            h.className = 'pwaPoignee';
            h.setAttribute('role', 'button');
            h.setAttribute('tabindex', '0');
            h.title = 'Tirer pour agrandir ou reduire';
            h.setAttribute('aria-label', 'Tirer pour agrandir ou reduire le panneau');
            h.innerHTML = '<span class="pwaPoigneeBarre"></span>';
            p.insertBefore(h, p.firstChild);

            var depart = null, bouge = false;
            var debut = function(y) { depart = y; bouge = false; };
            var suite = function(y) {
                if (depart === null) return;
                if (Math.abs(y - depart) > 8) bouge = true;
            };
            var fin = function(y) {
                if (depart === null) return;
                var dy = y - depart;
                depart = null;
                if (!bouge) { basculerPlein(); return; }   // simple appui
                if (dy < -40) { agrandir(); return; }
                if (dy > 40) { if (plein()) reduire(); else fermer(); }
            };
            h.addEventListener('pointerdown', function(e) {
                debut(e.clientY);
                try { h.setPointerCapture(e.pointerId); } catch (err) {}
            });
            h.addEventListener('pointermove', function(e) { suite(e.clientY); });
            h.addEventListener('pointerup', function(e) { fin(e.clientY); });
            h.addEventListener('pointercancel', function() { depart = null; });
            h.addEventListener('keydown', function(e) {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); basculerPlein(); }
            });
        }

        // --- Saisie d'un element : le formulaire a besoin de place ----------
        var agrandiParNous = false;
        function suivreSaisie() {
            var onglet = document.getElementById('drawTabNouveau');
            if (!onglet || onglet._feuilleSuivie) return;
            onglet._feuilleSuivie = true;
            var etatPrecedent = onglet.classList.contains('active');
            try {
                new MutationObserver(function() {
                    var actif = onglet.classList.contains('active');
                    if (actif === etatPrecedent) return;
                    etatPrecedent = actif;
                    if (!petitEcran() || replie()) return;
                    if (actif) {
                        if (!plein()) { agrandir(); agrandiParNous = true; }
                    } else if (agrandiParNous) {
                        // On ne defait que ce qu'on a fait : un plein ecran
                        // demande a la main doit rester.
                        agrandiParNous = false;
                        reduire();
                    }
                }).observe(onglet, { attributes: true, attributeFilter: ['class'] });
            } catch (e) {}
        }

        // --- Trace fraichement dessine -------------------------------------
        // L'onglet "Nouveau" est le plus souvent deja actif : l'observateur de
        // classe ne voit alors aucun changement quand on dessine. On s'accroche
        // donc a l'evenement de la carte, qui est le vrai signal.
        function suivreTrace(essai) {
            var carte = null;
            for (var k in window) {
                try {
                    var o = window[k];
                    if (o && o._container && o.eachLayer && o.getCenter && o.on) { carte = o; break; }
                } catch (e) {}
            }
            if (!carte) {
                if ((essai || 0) < 40) setTimeout(function() { suivreTrace((essai || 0) + 1); }, 600);
                return;
            }
            if (carte._feuilleTrace) return;
            carte._feuilleTrace = true;
            carte.on('draw:created', function() {
                // Le gestionnaire d'origine deplie le panneau et change d'onglet :
                // on le laisse passer avant d'agrandir.
                setTimeout(function() {
                    if (!petitEcran() || replie()) return;
                    if (!plein()) { agrandir(); agrandiParNous = true; }
                }, 350);
            });
        }

        // --- Message et fermeture a l'enregistrement -------------------------
        function message(txt) {
            // En haut de l'ecran : en bas, le message tombait la ou le panneau
            // vient de se refermer, sous les doigts et pres de la barre systeme.
            // Meme aspect que les autres messages de l'application.
            var t = document.createElement('div');
            t.className = 'pwaMessageHaut';
            t.setAttribute('role', 'status');
            t.style.cssText = 'position:fixed;top:calc(16px + env(safe-area-inset-top, 0px));'
                + 'left:50%;transform:translateX(-50%);background:rgba(40,40,40,0.92);color:#fff;'
                + 'padding:10px 18px;border-radius:22px;font:600 13px/1.3 var(--sans,Segoe UI,sans-serif);'
                + 'box-shadow:0 4px 14px rgba(0,0,0,0.28);z-index:100600;max-width:80vw;'
                + 'text-align:center;opacity:0;transition:opacity 0.25s;pointer-events:none;';
            t.textContent = txt;
            document.body.appendChild(t);
            setTimeout(function() { t.style.opacity = '1'; }, 20);
            setTimeout(function() { t.style.opacity = '0'; }, 2400);
            setTimeout(function() { if (t.parentNode) t.parentNode.removeChild(t); }, 2750);
        }
        function libelleTrace(couches) {
            if (!couches || couches.length !== 1 || typeof L === 'undefined') return 'Élément enregistré';
            var c = couches[0];
            if (c instanceof L.Marker) return 'Point enregistré';
            if (c instanceof L.Polygon) return 'Zone enregistrée';
            if (c instanceof L.Polyline) return 'Ligne enregistrée';
            return 'Élément enregistré';
        }
        function suivreEnregistrement() {
            if (typeof window.saveDrawnFeatures !== 'function') return;
            if (window.saveDrawnFeatures._feuille) return;
            var origine = window.saveDrawnFeatures;
            var enveloppe = function() {
                var couches = [];
                try {
                    if (typeof drawnItems !== 'undefined' && drawnItems.getLayers) {
                        couches = drawnItems.getLayers().slice();
                    }
                } catch (e) {}
                var libelle = libelleTrace(couches);
                var r = origine.apply(this, arguments);
                Promise.resolve(r).then(function(v) {
                    // Le code d'origine ecrit "N element(s) sauvegarde(s)" en cas
                    // de succes, "Erreur de sauvegarde" sinon.
                    var st = document.getElementById('drawStatus');
                    var txt = st ? (st.textContent || '') : '';
                    if (!/sauvegard/i.test(txt) || /erreur/i.test(txt)) return v;
                    message(libelle);
                    agrandiParNous = false;
                    fermer();
                    return v;
                }, function() {});
                return r;
            };
            enveloppe._feuille = true;
            window.saveDrawnFeatures = enveloppe;
        }

        function brancher(essai) {
            if (!panneau()) {
                if ((essai || 0) < 60) setTimeout(function() { brancher((essai || 0) + 1); }, 500);
                return;
            }
            poserPoignee();
            suivreSaisie();
            suivreTrace(0);
            suivreEnregistrement();
            setTimeout(function() { suivreSaisie(); suivreEnregistrement(); }, 2000);
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { brancher(0); });
        } else {
            brancher(0);
        }
    })();


    (function _iconesOeil() {
        // L'oeil des boutons "afficher / masquer" etait un emoji, dont le dessin
        // et la couleur dependent du systeme. On le remplace par une icone au
        // trait, qui suit la couleur du bouton (currentColor). L'etat masque
        // etait rendu par un barre : c'est desormais l'oeil barre.
        var VU = '<svg class="pwaOeil" width="15" height="15" viewBox="0 0 24 24" fill="none"'
            + ' stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
            + ' aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/>'
            + '<circle cx="12" cy="12" r="3"/></svg>';
        var MASQUE = '<svg class="pwaOeil" width="15" height="15" viewBox="0 0 24 24" fill="none"'
            + ' stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
            + ' aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8'
            + ' a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8'
            + ' a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>'
            + '<line x1="1" y1="1" x2="23" y2="23"/></svg>';
        function remplacer(b) {
            if (!b) return;
            var txt = b.textContent || '';
            if (txt.indexOf('👁') < 0) return;
            // Etat masque : le code d'origine barrait l'oeil.
            var barre = !!b.querySelector('[style*="line-through"]');
            var sup = b.querySelector('sup');
            b.innerHTML = (barre ? MASQUE : VU) + (sup ? sup.outerHTML : '');
            b.setAttribute('aria-pressed', barre ? 'true' : 'false');
            if (!b.title) b.title = barre ? 'Afficher' : 'Masquer';
        }
        function passe() {
            var vus = document.querySelectorAll('button, .filter-btn, .btn-cf-action');
            for (var i = 0; i < vus.length; i++) remplacer(vus[i]);
        }
        function brancher() {
            passe();
            var cible = document.getElementById('searchContainer') || document.body;
            if (!cible || cible._oeilObserve) return;
            cible._oeilObserve = true;
            var minuteur = null;
            try {
                new MutationObserver(function() {
                    clearTimeout(minuteur);
                    minuteur = setTimeout(passe, 120);
                }).observe(cible, { childList: true, subtree: true, characterData: true });
            } catch (e) {}
            // Les listes se reconstruisent souvent : une relecture differee suffit
            // a rattraper les boutons crees apres coup.
            setTimeout(passe, 1500);
            setTimeout(passe, 4000);
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', brancher);
        } else {
            brancher();
        }
    })();


    (function _partageEtCoordonnees() {
        // 1. Bouton "Partager" dans la bulle : nom, coordonnees et altitude.
        // 2. Fiche complete : Lambert 93 et altitude, qui n'y figuraient pas
        //    alors que la bulle et la fenetre resume les affichent deja.
        function pointParId(id) {
            var d = window.customFeaturesData || [];
            for (var i = 0; i < d.length; i++) {
                if (String(d[i].id) === String(id)) return d[i];
            }
            return null;
        }
        function centre(g) {
            if (!g || !g.coordinates) return null;
            try {
                if (g.type === 'Point') return { lat: g.coordinates[1], lon: g.coordinates[0] };
                var plat = null;
                if (g.type === 'Polygon') plat = g.coordinates[0];
                else if (g.type === 'LineString') plat = g.coordinates;
                else if (g.type === 'MultiPolygon') plat = g.coordinates[0][0];
                if (!plat || !plat.length) return null;
                var sx = 0, sy = 0;
                for (var i = 0; i < plat.length; i++) { sx += plat[i][0]; sy += plat[i][1]; }
                return { lat: sy / plat.length, lon: sx / plat.length };
            } catch (e) { return null; }
        }
        function lambert(lat, lon) {
            if (typeof window.wgs84ToLambert93 !== 'function') return null;
            try { return window.wgs84ToLambert93(lon, lat); } catch (e) { return null; }
        }
        function altitudeAffichee(id) {
            // La bulle a deja demande l'altitude : on lit sa valeur plutot que de
            // relancer une requete, pour rester dans le geste de l'utilisateur
            // (navigator.share exige une activation recente).
            var e = document.getElementById('elev-' + id);
            if (!e) return '';
            var m = String(e.textContent || '').match(/(-?\d+(?:[.,]\d+)?)\s*m/);
            return m ? m[1].replace(',', '.') : '';
        }
        function texteDuPoint(id) {
            var p = pointParId(id);
            if (!p) return null;
            var c = centre(p.geometry);
            if (!c) return null;
            var lignes = [p.name || 'Point'];
            lignes.push(c.lat.toFixed(6) + ', ' + c.lon.toFixed(6));
            var lb = lambert(c.lat, c.lon);
            if (lb) {
                lignes.push('Lambert 93 : X ' + Math.round(lb.x).toLocaleString('fr-FR')
                    + ' m, Y ' + Math.round(lb.y).toLocaleString('fr-FR') + ' m');
            }
            var alt = altitudeAffichee(id);
            if (alt) lignes.push('Altitude : ' + alt + ' m');
            return { titre: p.name || 'Point', texte: lignes.join('\n'),
                     url: 'https://www.google.com/maps?q=' + c.lat.toFixed(6) + ',' + c.lon.toFixed(6) };
        }
        function partager(id, bouton) {
            var d = texteDuPoint(id);
            if (!d) return;
            var reponse = function(mot) {
                var avant = bouton.textContent;
                bouton.textContent = mot;
                setTimeout(function() { bouton.textContent = avant; }, 1600);
            };
            if (navigator.share) {
                navigator.share({ title: d.titre, text: d.texte, url: d.url }).catch(function() {});
                return;
            }
            var complet = d.texte + '\n' + d.url;
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(complet).then(function() { reponse('Copie'); },
                                                            function() { reponse('Echec'); });
            } else {
                reponse('Indisponible');
            }
        }
        window._pwaPartagerPoint = partager;

        // --- Fiche complete : Lambert 93 et altitude ---------------------------
        function champ(titre, valeur, id) {
            return '<div class="detail-field"><label>' + titre + '</label><div class="value"'
                + (id ? ' id="' + id + '"' : '') + '>' + valeur + '</div></div>';
        }
        function completerFiche() {
            var corps = document.getElementById('modernDetailBody');
            if (!corps) return;
            var grilles = corps.querySelectorAll('.detail-section .detail-grid');
            for (var i = 0; i < grilles.length; i++) {
                var g = grilles[i];
                if (g._coordPosees) continue;
                var labels = g.querySelectorAll('.detail-field label');
                var lat = null, lon = null, deja = false;
                for (var j = 0; j < labels.length; j++) {
                    var t = String(labels[j].textContent || '').trim().toLowerCase();
                    var v = labels[j].parentNode.querySelector('.value');
                    var n = v ? parseFloat(String(v.textContent || '').replace(',', '.')) : NaN;
                    if (t === 'latitude' && !isNaN(n)) lat = n;
                    else if (t === 'longitude' && !isNaN(n)) lon = n;
                    else if (t.indexOf('lambert') === 0 || t === 'altitude') deja = true;
                }
                if (lat === null || lon === null || deja) continue;
                g._coordPosees = true;
                var lb = lambert(lat, lon);
                var ajout = '';
                if (lb) {
                    ajout += champ('Lambert 93 X', Math.round(lb.x).toLocaleString('fr-FR') + ' m', '');
                    ajout += champ('Lambert 93 Y', Math.round(lb.y).toLocaleString('fr-FR') + ' m', '');
                }
                var idAlt = 'pwaFicheAlt' + i;
                ajout += champ('Altitude', '…', idAlt);
                g.insertAdjacentHTML('beforeend', ajout);
                (function(cible, la, lo) {
                    var e = document.getElementById(cible);
                    if (!e) return;
                    if (typeof window.getElevation !== 'function') { e.textContent = 'non disponible'; return; }
                    window.getElevation(la, lo).then(function(z) {
                        e.textContent = (z !== null && z !== undefined) ? (Math.round(z) + ' m') : 'non disponible';
                    }, function() { e.textContent = 'non disponible'; });
                })(idAlt, lat, lon);
            }
        }
        function brancher() {
            var p = document.getElementById('modernDetailPanel') || document.body;
            if (!p || p._coordObserve) return;
            p._coordObserve = true;
            var minuteur = null;
            try {
                new MutationObserver(function() {
                    clearTimeout(minuteur);
                    minuteur = setTimeout(completerFiche, 150);
                }).observe(p, { childList: true, subtree: true });
            } catch (e) {}
            completerFiche();
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', brancher);
        } else {
            brancher();
        }
    })();


    (function _hypothesesToponymeSeul() {
        // Les hypotheses lexicales etaient calculees sur le NOM DU POINT
        // ("Point Test", "Position partagee - 02:09") : correspondances sans
        // valeur, et l'association enregistree portait sur ce nom au lieu d'un
        // toponyme. On part desormais du toponyme cadastral qui contient le
        // point ; sans toponyme contenant, aucune hypothese n'est proposee.
        function normaliser(t) {
            return String(t || '').toLowerCase().normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
        }
        function present(liste, champ, nom) {
            if (!liste || !liste.length) return false;
            var c = normaliser(nom);
            if (!c) return false;
            for (var i = 0; i < liste.length; i++) {
                if (normaliser(liste[i][champ]) === c) return true;
            }
            return false;
        }
        function estToponyme(nom) { return present(window.searchData, 'nom', nom); }
        function estNomDePoint(nom) { return present(window.customFeaturesData, 'name', nom); }
        function ficheDuPoint(nom) {
            var p = document.getElementById('modernDetailPanel');
            if (!p || p.className.indexOf('open') < 0) return false;
            var t = document.getElementById('modernDetailTitle');
            return !!t && normaliser(t.textContent) === normaliser(nom);
        }
        // Le toponyme contenant est deja calcule par la fiche, qui l'affiche en
        // tete du sous-titre ; currentCfData n'est pas accessible d'ici, on lit
        // donc ce que la fiche a ecrit.
        function toponymeContenant() {
            var sub = document.getElementById('modernDetailCommune');
            var sp = sub ? sub.querySelector('span') : null;
            var t = sp ? String(sp.textContent || '').trim() : '';
            if (t && t.indexOf(',') > 0) t = t.split(',')[0].trim();
            return t.replace(/…$/, '').trim();
        }
        // La section est construite par la carte : on corrige apres coup le
        // toponyme porte par le conteneur (c'est lui qui sera enregistre) et on
        // nomme la source dans l'entete.
        function corriger() {
            var sec = document.getElementById('detailCfHypothesesSection');
            if (!sec) return;
            var c = sec.querySelector('.hypotheses-container');
            if (!c) return;
            var nom = c.getAttribute('data-toponyme') || '';
            if (!nom || !estNomDePoint(nom) || estToponyme(nom)) return;
            var t = toponymeContenant();
            if (!t) { sec.innerHTML = ''; return; }
            c.setAttribute('data-toponyme', t);
            var h = c.querySelector('.hypotheses-header');
            if (h && !h.dataset.pwaToponyme) {
                h.dataset.pwaToponyme = t;
                h.textContent = h.textContent + ' - ' + t;
            }
        }
        function brancher(essai) {
            if (typeof window.searchLexiqueMultiple !== 'function') {
                if ((essai || 0) < 60) setTimeout(function() { brancher((essai || 0) + 1); }, 500);
                return;
            }
            if (!window.searchLexiqueMultiple._toponymeSeul) {
                var origine = window.searchLexiqueMultiple;
                var enveloppe = function(nom) {
                    if (nom && estNomDePoint(nom) && !estToponyme(nom)) {
                        // Le toponyme n'est lu dans la fiche que si c'est bien
                        // CE point qui y est affiche : sinon (generation d'un
                        // rapport, fiche restee ouverte) on prendrait le
                        // toponyme d'un autre point.
                        var t = ficheDuPoint(nom) ? toponymeContenant() : '';
                        return t ? origine.call(this, t) : [];
                    }
                    return origine.apply(this, arguments);
                };
                enveloppe._toponymeSeul = true;
                window.searchLexiqueMultiple = enveloppe;
            }
            var panneau = document.getElementById('modernDetailPanel') || document.body;
            if (panneau && !panneau._hypoObserve) {
                panneau._hypoObserve = true;
                var minuteur = null;
                new MutationObserver(function() {
                    clearTimeout(minuteur);
                    minuteur = setTimeout(corriger, 120);
                }).observe(panneau, { childList: true, subtree: true });
            }
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { brancher(0); });
        } else {
            brancher(0);
        }
    })();


    (function _filtresRepliables() {
        function compter() {
            var n = 0;
            ['cfLayerSelect', 'cfColorSelect', 'cfCommuneSelect', 'cfPeriodeSelect'].forEach(function(id) {
                var s = document.getElementById(id);
                if (s && s.value) n++;
            });
            var hb = document.getElementById('hiddenCommunesBar');
            if (hb && hb.style.display !== 'none' && hb.offsetParent !== null) n++;
            return n;
        }
        function poser(essai) {
            var f = document.getElementById('cfFilters');
            if (!f || !f.firstElementChild) {
                if ((essai || 0) < 60) setTimeout(function() { poser((essai || 0) + 1); }, 500);
                return;
            }
            if (f.querySelector('.cfBascule')) return;
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'cfBascule';
            b.title = 'Afficher ou masquer les filtres';
            f.firstElementChild.appendChild(b);
            function etiquette() {
                var n = compter();
                b.textContent = 'Filtres' + (n ? ' (' + n + ')' : '');
                b.classList.toggle('cfActif', n > 0);
                b.setAttribute('aria-expanded', f.classList.contains('cfReplie') ? 'false' : 'true');
            }
            b.addEventListener('click', function() {
                f.classList.toggle('cfReplie');
                etiquette();
            });
            f.addEventListener('change', etiquette);
            f.addEventListener('click', function() { setTimeout(etiquette, 0); });
            // Filtres replies par defaut sur tous les ecrans (demande du 2026-12-04) ;
            // le bouton Filtres les ouvre et indique combien sont actifs.
            f.classList.add('cfReplie');
            etiquette();
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function() { poser(0); });
        } else {
            poser(0);
        }
    })();


    // === Bulle : bouton "Fiche", et pas d'ouverture automatique sur mobile ===
    // Le second appui sur un marqueur REFERME la bulle (comportement Leaflet) :
    // il ne peut donc pas servir a ouvrir la fiche. On la rend accessible par un
    // bouton, et on renomme "voir +" en "Resume" pour lever l'ambiguite entre la
    // fenetre resume et la fiche complete.
    (function _bulleVoirFiche() {
        var petitEcran = Math.min(screen.width, screen.height) <= 820;
        function carte() {
            for (var k in window) {
                try {
                    var o = window[k];
                    if (o && o._container && o.eachLayer && o.getCenter && o.on) return o;
                } catch (e) {}
            }
            return null;
        }
        function ouvrirFiche(id) {
            var it = document.querySelector('.custom-feature-item[data-id="' + id + '"]');
            if (it) it.click();       // la liste ouvre la fiche (gestionnaire delegue)
        }
        function brancher(essai) {
            var map = carte();
            if (!map) { if ((essai || 0) < 30) setTimeout(function() { brancher((essai || 0) + 1); }, 600); return; }
            map.on('popupopen', function(e) {
                var el = e.popup && e.popup.getElement && e.popup.getElement();
                if (!el) return;
                var div = el.querySelector('[id^="popup-"]');
                if (!div) return;                       // bulle de toponyme : inchangee
                var id = div.id.replace('popup-', '');
                // "voir +" ouvre la fenetre resume : on le nomme ainsi.
                var tete = div.firstElementChild;
                var vp = tete && tete.querySelector('button');
                if (vp && /voir/i.test(vp.textContent)) vp.textContent = 'Resume';
                // Bouton "Fiche" ajoute a la rangee d'actions.
                // Crayon d'edition : deplace dans l'entete, juste avant "Resume".
                // On le reconnait a son appel openEditCustomModal et non a son
                // rang : la rangee d'actions change (bouton "Fiche" ajoute).
                var crayon = div.querySelector('button[onclick*="openEditCustomModal"]');
                if (tete && crayon && crayon !== vp && !crayon.classList.contains('pwaCrayon')) {
                    crayon.classList.add('pwaCrayon');
                    crayon.title = 'Editer';
                    tete.insertBefore(crayon, vp || null);
                }
                var actions = div.lastElementChild;
                if (actions && !actions.querySelector('.pwaVoirFiche')) {
                    var b = document.createElement('button');
                    b.className = 'pwaVoirFiche';
                    b.type = 'button';
                    b.textContent = 'Fiche';
                    b.onclick = function(ev) { ev.stopPropagation(); ouvrirFiche(id); };
                    // apres "+ Selection" : l'ajout a la selection reste la premiere
                    // action de la rangee, "Fiche" ferme la marche.
                    actions.appendChild(b);
                }
                // Zoom : centre la carte sur le point, juste a gauche de Partager.
                if (actions && !actions.querySelector('.pwaZoom')
                    && typeof window.zoomToCustomFeature === 'function') {
                    var zb = document.createElement('button');
                    zb.className = 'pwaZoom';
                    zb.type = 'button';
                    zb.textContent = 'Zoom';
                    zb.title = 'Centrer la carte sur ce point';
                    zb.onclick = function(ev) {
                        ev.stopPropagation();
                        var liste = window.customFeaturesData || [];
                        for (var i = 0; i < liste.length; i++) {
                            if (String(liste[i].id) === String(id)) {
                                window.zoomToCustomFeature(liste[i]);
                                return;
                            }
                        }
                    };
                    actions.appendChild(zb);
                }
                // Partage : nom, coordonnees et altitude, a droite de la rangee.
                if (actions && !actions.querySelector('.pwaPartage')
                    && typeof window._pwaPartagerPoint === 'function') {
                    var sp = document.createElement('button');
                    sp.className = 'pwaPartage';
                    sp.type = 'button';
                    sp.textContent = 'Partager';
                    sp.title = 'Partager les coordonnees de ce point';
                    sp.onclick = function(ev) { ev.stopPropagation(); window._pwaPartagerPoint(id, sp); };
                    actions.appendChild(sp);
                }
                if (!petitEcran) return;
                // Sur mobile la fiche ne s'ouvre plus toute seule : le gestionnaire
                // d'origine la cherche par [data-id], on retire l'attribut le temps
                // de son passage puis on le remet.
                var item = document.querySelector('.custom-feature-item[data-id="' + id + '"]');
                if (!item) return;
                item.removeAttribute('data-id');
                setTimeout(function() { item.setAttribute('data-id', id); }, 0);
            });
            try {
                var f = map._events && map._events.popupopen;
                if (f && f.length > 1) f.unshift(f.pop());
            } catch (e) {}
        }
        brancher(0);
    })();




    // === Visionneuse photo : liste et index assainis ===
    // On retire les URL vides et on ramene l'index dans les bornes : sans cela
    // un point n'ayant que sa seconde photo ouvrait un src="undefined".
    (function _sanePhotoLightbox() {
        function wrap() {
            var orig = window.openPhotoLightbox;
            if (typeof orig !== 'function' || orig._assaini) return false;
            var patched = function(urls, startIndex) {
                var _pageUrl = location.href.split('#')[0];   // marqueur _lbPageUrl
                var propres = (urls || []).filter(function(u) {
                    if (typeof u !== 'string' || !u || u === 'undefined' || u === 'null') return false;
                    // Une <img> sans attribut src renvoie l'URL de la PAGE via i.src :
                    // l'ecarter, sinon la visionneuse affiche le HTML de la carte.
                    if (u.split('#')[0] === _pageUrl) return false;
                    if (/\.(html?|php)(\?|$)/i.test(u)) return false;
                    return true;
                });
                propres = propres.filter(function(u, i) { return propres.indexOf(u) === i; });
                if (!propres.length) return;
                var i = parseInt(startIndex, 10);
                if (!(i >= 0) || i >= propres.length) i = 0;
                return orig.call(this, propres, i);
            };
            patched._assaini = 1;
            window.openPhotoLightbox = patched;
            return true;
        }
        if (!wrap()) {
            var n = 0;
            var t = setInterval(function() { if (wrap() || ++n > 40) clearInterval(t); }, 400);
        }
    })();


    // === Images Google Drive bornees sur mobile ===
    // =s0 = taille d'origine (jusqu'a 48 Mpx) : decodage impossible sur
    // telephone -> image noire. On borne, et on retente plus petit en cas
    // d'echec. Sur grand ecran on ne touche a rien.
    (function _capDriveImages() {
        var petitEcran = Math.min(screen.width, screen.height) <= 820;
        if (!petitEcran) return;
        var CAP = '=s4000';
        function borne(img) {
            if (!img || img.tagName !== 'IMG') return;
            var s = img.getAttribute('src') || '';
            if (s.indexOf('lh3.googleusercontent.com') < 0) return;
            if (/=s0$/.test(s)) img.setAttribute('src', s.replace(/=s0$/, CAP));
        }
        function replier(e) {
            var img = e.target;
            if (!img || img.tagName !== 'IMG' || img._repli) return;
            var s = img.getAttribute('src') || '';
            if (s.indexOf('lh3.googleusercontent.com') < 0) return;
            var m = s.match(/=s(\d+)$/);
            var actuel = m ? parseInt(m[1], 10) : 0;
            var suivant = (actuel === 0 || actuel > 2048) ? 2048 : (actuel > 1200 ? 1200 : 0);
            if (!suivant) return;
            img._repli = 1;
            img.setAttribute('src', s.replace(/=s\d+$/, '=s' + suivant));
        }
        document.addEventListener('error', replier, true);
        try {
            new MutationObserver(function(muts) {
                for (var i = 0; i < muts.length; i++) {
                    var m = muts[i];
                    if (m.type === 'attributes') { borne(m.target); continue; }
                    for (var j = 0; j < m.addedNodes.length; j++) {
                        var n = m.addedNodes[j];
                        if (n.nodeType !== 1) continue;
                        if (n.tagName === 'IMG') borne(n);
                        else if (n.querySelectorAll) {
                            var l = n.querySelectorAll('img');
                            for (var k = 0; k < l.length; k++) borne(l[k]);
                        }
                    }
                }
            }).observe(document.documentElement, {
                subtree: true, childList: true, attributes: true, attributeFilter: ['src']
            });
        } catch (e) {}
        var deja = document.querySelectorAll('img');
        for (var i = 0; i < deja.length; i++) borne(deja[i]);
    })();


    // === Altitude : correctif pour les cartes DEJA PUBLIEES ===
    // Le HTML genere appelle api.open-elevation.com (hors service) et une URL
    // IGN incorrecte (/calcul/alt/ sans `resource`). On redefinit les deux
    // fonctions globales ; les cartes regenerees embarquent deja le correctif.
    (function _fixAltitudeIGN() {
        var IGN_ALTI = 'https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json';
        function _ignZ(lats, lons) {
            var url = IGN_ALTI + '?lon=' + lons.join('|') + '&lat=' + lats.join('|')
                    + '&zonly=true&resource=ign_rge_alti_wld';
            return fetch(url).then(function(r) { return r.ok ? r.json() : null; })
                .then(function(j) { return (j && j.elevations) || null; })
                .catch(function() { return null; });
        }
        function _num(z) {
            if (z && typeof z === 'object') z = z.z;
            return (typeof z === 'number' && z !== -99999) ? Math.round(z) : null;
        }
        function apply() {
            window.getElevation = function(lat, lon) {
                return _ignZ([lat], [lon]).then(function(ev) { return _num(ev && ev[0]); });
            };
            window.getAltitudesBatch = function(coordsList) {
                var valid = (coordsList || []).filter(function(c) { return c && c.lat && c.lon; });
                if (!valid.length) return Promise.resolve({});
                var out = {}, chunks = [];
                for (var i = 0; i < valid.length; i += 50) chunks.push(valid.slice(i, i + 50));
                return chunks.reduce(function(prev, ch) {
                    return prev.then(function() {
                        var lats = ch.map(function(c) { return c.lat; });
                        var lons = ch.map(function(c) { return c.lon; });
                        return _ignZ(lats, lons).then(function(ev) {
                            if (!ev) return;
                            ch.forEach(function(c, k) {
                                var z = _num(ev[k]);
                                if (z !== null) out[c.lat + ',' + c.lon] = z;
                            });
                        });
                    });
                }, Promise.resolve()).then(function() { return out; });
            };
        }
        apply();
        setTimeout(apply, 2500);
    })();


    // === Theme "Something Found" pour les cartes DEJA PUBLIEES ===
    // Les cartes generees en Moderne Light portent #themeClairOverride. On leur
    // empile theme-found.css (charge depuis la racine du depot) sans les
    // regenerer. Une carte generee avec ui_style='modern_found' porte deja
    // #themeFoundOverride -> on ne fait rien. Une carte Classique ou Moderne
    // sombre n'a pas #themeClairOverride -> on ne fait rien non plus.
    (function _applyFoundTheme() {
        var THEME_V = 'ad66ebe043';
        function go() {
            if (!document.getElementById('themeClairOverride')) return;
            if (document.getElementById('themeFoundOverride')) return;
            if (document.getElementById('themeFoundLink')) return;
            // Masque le temps du chargement pour eviter un clignotement de
            // l'ancien theme. Retire des que la feuille est la, en erreur, ou
            // au bout de 1,5 s (hors-ligne au tout premier chargement).
            var hide = document.createElement('style');
            hide.id = 'themeFoundHide';
            hide.textContent = '#searchContainer,#modernDetailPanel,#floatingButtons,'
                             + '#modernLayerControl{visibility:hidden!important}';
            (document.head || document.documentElement).appendChild(hide);
            var unhide = function() {
                var h = document.getElementById('themeFoundHide');
                if (h && h.parentNode) h.parentNode.removeChild(h);
            };
            var link = document.createElement('link');
            link.id = 'themeFoundLink';
            link.rel = 'stylesheet';
            link.href = 'theme-found.css?v=' + THEME_V;
            link.onload = unhide;
            link.onerror = unhide;
            setTimeout(unhide, 5000);
            // Ajoute en FIN de document : l'ordre de cascade le place apres
            // #themeClairOverride, donc il gagne a specificite egale.
            document.documentElement.appendChild(link);
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', go, { once: true });
        } else {
            go();
        }
    })();


    // === Correctif iOS: icones de la carte (loupe + calque) ===
    // Loupe (#panelToggle .icon) : le glyphe Unicode ⌕ depend de la police
    // systeme -> sur iOS (police d'Apple) il deborde du bouton / rend mal.
    // On le remplace par un SVG loupe taille pour le bouton (rendu identique
    // partout). Le badge de comptage (#panelBadge, frere de .icon) reste
    // intact. Calque (.modern-layer-control) : SVG 16px -> 22px dans un bouton
    // 44px (cible tactile Apple). Runtime -> vaut pour TOUTES les cartes sans
    // regeneration. Sur une carte sans ces elements, ne fait rien.
    (function _pwaMapIconsFix() {
        // iOS UNIQUEMENT (iPhone/iPad) : c'est la police d'Apple qui rend le
        // glyphe loupe ⌕ mal. Desktop et Android: AUCUN changement (le glyphe
        // et le calque y sont deja corrects).
        var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent || '')
            || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
        if (!isIOS) return;
        if (!document.getElementById('pwaMapIconsFixStyle')) {
            var st = document.createElement('style');
            st.id = 'pwaMapIconsFixStyle';
            st.textContent =
                '#panelToggle .icon{display:flex;align-items:center;justify-content:center;font-size:0;line-height:0;}' +
                '#panelToggle .icon svg{width:24px;height:24px;display:block;}' +
                '.modern-layer-control .layer-toggle{width:44px !important;height:44px !important;padding:0 !important;display:flex;align-items:center;justify-content:center;}' +
                '.modern-layer-control .layer-toggle svg{width:22px;height:22px;}';
            (document.head || document.documentElement).appendChild(st);
        }
        // #panelToggle est construit par le script de la carte APRES le
        // chargement de pwa-ui.js: on reessaie jusqu'a ce qu'il existe. Le
        // span .icon n'est jamais reecrit ensuite (seul #panelBadge.textContent
        // change), donc le SVG n'est pas ecrase.
        function swapLoupe() {
            var ic = document.querySelector('#panelToggle .icon');
            if (!ic) return false;
            if (!ic.querySelector('svg')) {
                ic.innerHTML = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"></circle><line x1="20.5" y1="20.5" x2="16.5" y2="16.5"></line></svg>';
            }
            return true;
        }
        if (swapLoupe()) return;
        var tries = 0;
        var iv = setInterval(function() {
            if (swapLoupe() || ++tries > 40) clearInterval(iv);
        }, 300);
    })();

    var DB_NAME = 'topo-sync';
    var DB_VERSION = 4;
    var STORE = 'queue';
    var BATCH_STORE = 'precacheBatches';  // 1 entree par pre-cache lance par l'utilisateur
    var TRACK_STORE = 'tracks';           // 1 entree par parcours de marche enregistre
    var VS_STORE = 'viewsheds';           // 1 entree par champ de visibilite sauvegarde

    // ===== Patch Leaflet: zoom au-dela du max n'efface plus le calque =====
    // Par defaut, quand on zoome au-dela du maxZoom d'une couche, Leaflet la
    // fait disparaitre. On preferere garder les tuiles upscalees (floues mais
    // visibles) pour le reperage offline. On force donc maxNativeZoom = ancien
    // maxZoom (= dernier zoom ou les tuiles existent reellement) et on bump
    // maxZoom a 22 (limite Leaflet). Idem pour minNativeZoom / minZoom.
    function _patchTileLayerOptions(layer) {1111
        if (!layer || !layer.options) return;
        // Ne PAS patcher les couches WMS (ex. cadastre CADASTRALPARCELS) : ce patch
        // native-zoom/upscaling est concu pour les tuiles XYZ/WMTS ; sur du WMS
        // (GetMap par bbox) il casse le rendu ("clignote puis ne charge pas").
        if (layer.wmsParams) return;
        var o = layer.options;
        // Zoom natif REEL du serveur de cette couche (au-dela, le serveur n'a
        // pas de tuile: certains -- OpenTopoMap -- renvoient un PNG "max zoom"
        // au lieu d'une erreur, donc ne JAMAIS demander au-dela). Capture une
        // seule fois, avant tout bump.
        if (o._pwaServerMax == null) {
            o._pwaServerMax = (o.maxNativeZoom != null) ? o.maxNativeZoom: (o.maxZoom != null ? o.maxZoom : 19);
        }
        // maxNativeZoom = max serveur reel: Leaflet AGRANDIT lui-meme au-dela
        // (flou mais propre, sans tuile placeholder serveur).
        o.maxNativeZoom = o._pwaServerMax;
        // minNativeZoom = 8 (zoom min du contexte Corse pre-cache) : au DEZOOM
        // sous 8, Leaflet REDUIT les tuiles z8 au lieu de demander z6/z7 non
        // caches -> pas de trou au dezoom non plus.
        o.minNativeZoom = 8;
        o.maxZoom = 22;
        o.minZoom = 0;
        _attachTileErrorFallback(layer);
    }

    // Fallback robuste INDEPENDANT des metadonnees: si une tuile echoue
    // HORS-LIGNE (zoom au-dela du cache, ex: contexte Corse z>10), on baisse
    // maxNativeZoom de cette couche au niveau qui echoue -1. Leaflet agrandit
    // alors la tuile cachee la plus profonde -> flou mais JAMAIS de trou.
    // Converge tout seul vers le zoom reellement cache, par couche, sans
    // savoir ce qui a ete telecharge.
    function _attachTileErrorFallback(layer) {
        if (!layer || layer.__pwaTileErrHook) return;
        layer.__pwaTileErrHook = true;
        layer.on('tileerror', function(e) {
            try {
                var offline = (typeof isAppOffline === 'function') ? isAppOffline() : !navigator.onLine;
                if (!offline) return;
                var z = (e && e.coords && typeof e.coords.z === 'number')
                    ? e.coords.z: (layer._map ? layer._map.getZoom() : null);
                if (z == null) return;
                var cur = (layer.options.maxNativeZoom != null) ? layer.options.maxNativeZoom: 21;
                var target = Math.max(8, Math.min(cur, z) - 1);
                if (target < cur) {
                    layer.options.maxNativeZoom = target;
                    if (layer._map) { try { layer.redraw(); } catch(_e) {} }
                }
            } catch(_e) {}
        });
    }
    if (typeof L !== 'undefined' && L.TileLayer && L.TileLayer.prototype) {
        var _origTLOnAdd = L.TileLayer.prototype.onAdd;
        L.TileLayer.prototype.onAdd = function(map) {
            _patchTileLayerOptions(this);
            // Egalement bump la map elle-meme pour autoriser le zoom au-dela
            if (map && map.options) {
                if (map.options.maxZoom == null || map.options.maxZoom < 22) map.options.maxZoom = 22;
                if (map.options.minZoom == null || map.options.minZoom > 0) map.options.minZoom = 0;
            }
            return _origTLOnAdd.call(this, map);
        };
    }
    // Patcher aussi les layers deja attaches a la map au moment du chargement.
    function _patchExistingTileLayers() {
        if (typeof L === 'undefined') return;
        try {
            var map = (typeof findLeafletMap === 'function') ? findLeafletMap() : null;
            if (!map) return;
            if (map.options) {
                if (map.options.maxZoom == null || map.options.maxZoom < 22) map.options.maxZoom = 22;
                if (map.options.minZoom == null || map.options.minZoom > 0) map.options.minZoom = 0;
            }
            map.eachLayer(function(l) {
                if (l instanceof L.TileLayer) _patchTileLayerOptions(l);
            });
        } catch(_e) {}
    }

    // ===== maxNativeZoom adaptatif (anti-disparition hors-ligne) =====
    // Zoom max REELLEMENT telecharge: contexte Corse leger=10 / complet=14,
    // ou zmax des zones/communes pre-cachees. HORS-LIGNE on cale
    // maxNativeZoom dessus -> Leaflet AGRANDIT lui-meme au-dela (flou mais
    // present, sans dependre du SW ni de tuiles lisibles). EN LIGNE on garde
    // un maxNativeZoom haut (detail reseau complet).
    function _computeMaxCachedZoom() {
        return dbBatchAll().then(function(batches) {
            var mx = 0;
            (batches || []).forEach(function(b) {
                if (b.kind !== 'context' && b.zmax) mx = Math.max(mx, b.zmax);
            });
            var lvl = (typeof _getCorseContextLevel === 'function') ? _getCorseContextLevel() : '';
            if (lvl === 'full') mx = Math.max(mx, 14);
            else if (lvl === 'light') mx = Math.max(mx, 10);
            try {
                var z = getStoredZone();
                if (z && z.zmax) mx = Math.max(mx, z.zmax);
            } catch(_e) {}
            return mx || null;
        }).catch(function() { return null; });
    }
    // Zoom max reellement cache (indice metadonnees), maj par
    // _applyAdaptiveNativeZoom. Sert a RE-ARMER maxNativeZoom avant chaque
    // changement de vue: ainsi une zone detaillee re-tente son zoom natif
    // (net) au lieu de rester bloquee sur le cap baisse par 'tileerror'
    // dans une zone contexte-seul.
    var _maxCachedHint = null;
    function _setupNativeZoomReprobe(attempt) {
        attempt = attempt || 0;
        var map = (typeof findLeafletMap === 'function') ? findLeafletMap() : null;
        if (!map) {
            if (attempt < 15) setTimeout(function() { _setupNativeZoomReprobe(attempt + 1); }, 700);
            return;
        }
        if (map.__pwaReprobe) return;
        map.__pwaReprobe = true;
        function rearm() {
            var offline = (typeof isAppOffline === 'function') ? isAppOffline() : !navigator.onLine;
            if (!offline) return;
            var ceil = _maxCachedHint || 21;
            map.eachLayer(function(l) {
                if (!(l instanceof L.TileLayer)) return;
                // Ne jamais depasser le max serveur reel de la couche.
                var sMax = (l.options._pwaServerMax != null) ? l.options._pwaServerMax: 21;
                var c = Math.min(ceil, sMax);
                if (l.options.maxNativeZoom !== c) {
                    // Pas de redraw: le move/zoom en cours va re-demander les
                    // tuiles avec cette nouvelle valeur. 'tileerror' rabaissera
                    // uniquement la ou le cache est moins profond.
                    l.options.maxNativeZoom = c;
                }
            });
        }
        map.on('zoomstart', rearm);
        map.on('movestart', rearm);
    }

    function _applyAdaptiveNativeZoom() {
        if (typeof L === 'undefined') return;
        var map = (typeof findLeafletMap === 'function') ? findLeafletMap() : null;
        if (!map) return;
        var offline = (typeof isAppOffline === 'function') ? isAppOffline() : !navigator.onLine;
        _computeMaxCachedZoom().then(function(maxCached) {
            _maxCachedHint = maxCached || null;  // memorise pour le re-armement
            map.eachLayer(function(l) {
                if (!(l instanceof L.TileLayer)) return;
                var sMax = (l.options._pwaServerMax != null) ? l.options._pwaServerMax: 21;
                if (offline && maxCached) {
                    // Hors-ligne avec indice: cap au zoom cache (sans depasser
                    // le max serveur) -> upscale CSS
                    var capO = Math.min(maxCached, sMax);
                    if (l.options.maxNativeZoom !== capO) {
                        l.options.maxNativeZoom = capO;
                        if (l._map) try { l.redraw(); } catch(_e) {}
                    }
                } else if (offline) {
                    // Hors-ligne SANS metadonnees: on ne force PAS un cap haut
                    // (ferait clignoter des trous). Le hook 'tileerror'
                    // (_attachTileErrorFallback) baissera tout seul au besoin.
                } else {
                    // En ligne: cap au max serveur reel de la couche. Au-dela,
                    // Leaflet agrandit la derniere tuile nette (flou mais propre)
                    // -> pas de tuile placeholder "max zoom" du serveur.
                    if (l.options.maxNativeZoom !== sMax) {
                        l.options.maxNativeZoom = sMax;
                        if (l._map) try { l.redraw(); } catch(_e) {}
                    }
                }
            });
        });
    }

    // ===== Mode test hors-ligne simule =====
    // Permet de declencher le comportement offline (queue, marker orange, etc.)
    // sans avoir a couper la 4G. Stocke dans sessionStorage pour survivre aux
    // rechargements de page du test, mais reset a la fermeture de l'onglet.
    function isForcedOffline() {
        try { return sessionStorage.getItem('pwaForceOffline') === '1'; }
        catch(_e) { return false; }
    }
    function setForcedOffline(v) {
        try {
            if (v) sessionStorage.setItem('pwaForceOffline', '1');
            else sessionStorage.removeItem('pwaForceOffline');
        } catch(_e) {}
        // Informer le SW pour qu'il traite aussi comme offline
        if (navigator.serviceWorker && navigator.serviceWorker.controller) {
            navigator.serviceWorker.controller.postMessage({
                type: 'SET_FORCE_OFFLINE', value: !!v
            });
        }
        // Re-caler maxNativeZoom (test offline = comme hors-ligne reel)
        try { if (typeof _applyAdaptiveNativeZoom === 'function') _applyAdaptiveNativeZoom(); } catch(_e) {}
    }
    // Etat composite: online seulement si navigator.onLine ET pas forced
    function isAppOffline() {
        return isForcedOffline() || !navigator.onLine;
    }

    // ===== IndexedDB helpers =====
    function openDb() {
        return new Promise(function(resolve, reject) {
            var req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = function(e) {
                var db = e.target.result;
                if (!db.objectStoreNames.contains(STORE)) {
                    db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
                }
                if (!db.objectStoreNames.contains(BATCH_STORE)) {
                    db.createObjectStore(BATCH_STORE, { keyPath: 'id' });
                }
                if (!db.objectStoreNames.contains(TRACK_STORE)) {
                    db.createObjectStore(TRACK_STORE, { keyPath: 'id' });
                }
                if (!db.objectStoreNames.contains(VS_STORE)) {
                    db.createObjectStore(VS_STORE, { keyPath: 'id' });
                }
            };
            req.onsuccess = function() { resolve(req.result); };
            req.onerror = function() { reject(req.error); };
        });
    }

    function dbAdd(item) {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(STORE, 'readwrite');
                var req = tx.objectStore(STORE).add(item);
                req.onsuccess = function() { resolve(req.result); };
                req.onerror = function() { reject(req.error); };
            });
        });
    }

    function dbAll() {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(STORE, 'readonly');
                var req = tx.objectStore(STORE).getAll();
                req.onsuccess = function() { resolve(req.result || []); };
                req.onerror = function() { reject(req.error); };
            });
        });
    }

    function dbDel(id) {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(STORE, 'readwrite');
                var req = tx.objectStore(STORE).delete(id);
                req.onsuccess = function() { resolve(); };
                req.onerror = function() { reject(req.error); };
            });
        });
    }

    // ===== Batches de pre-cache (1 par DL lance par l'utilisateur) =====
    // {id, label, kind, date, zmin, zmax, count, urls:[...], contextCache?}
    // urls: liste des URLs tuiles -> permet une suppression selective sans
    // toucher aux tuiles partagees par un autre batch conserve.
    function dbBatchPut(batch) {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(BATCH_STORE, 'readwrite');
                var req = tx.objectStore(BATCH_STORE).put(batch);
                req.onsuccess = function() { resolve(); };
                req.onerror = function() { reject(req.error); };
            });
        });
    }
    function dbBatchAll() {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(BATCH_STORE, 'readonly');
                var req = tx.objectStore(BATCH_STORE).getAll();
                req.onsuccess = function() { resolve(req.result || []); };
                req.onerror = function() { reject(req.error); };
            });
        }).catch(function() { return []; });
    }
    function dbBatchDel(id) {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(BATCH_STORE, 'readwrite');
                var req = tx.objectStore(BATCH_STORE).delete(id);
                req.onsuccess = function() { resolve(); };
                req.onerror = function() { reject(req.error); };
            });
        });
    }

    // ===== Parcours de marche (tracks) — store IndexedDB dedie =====
    function dbTrackPut(track) {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(TRACK_STORE, 'readwrite');
                var req = tx.objectStore(TRACK_STORE).put(track);
                req.onsuccess = function() { resolve(); };
                req.onerror = function() { reject(req.error); };
            });
        });
    }
    function dbTrackAll() {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(TRACK_STORE, 'readonly');
                var req = tx.objectStore(TRACK_STORE).getAll();
                req.onsuccess = function() { resolve(req.result || []); };
                req.onerror = function() { reject(req.error); };
            });
        }).catch(function() { return []; });
    }
    function dbTrackGet(id) {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(TRACK_STORE, 'readonly');
                var req = tx.objectStore(TRACK_STORE).get(id);
                req.onsuccess = function() { resolve(req.result || null); };
                req.onerror = function() { reject(req.error); };
            });
        }).catch(function() { return null; });
    }
    function dbTrackDel(id) {
        return openDb().then(function(db) {
            return new Promise(function(resolve, reject) {
                var tx = db.transaction(TRACK_STORE, 'readwrite');
                var req = tx.objectStore(TRACK_STORE).delete(id);
                req.onsuccess = function() { resolve(); };
                req.onerror = function() { reject(req.error); };
            });
        });
    }

    // ===== Sync queue: wrapper fetch =====
    // Intercepte les fetch vers Supabase REST + Storage et, si offline ou si
    // l'appel echoue, met l'operation en queue pour replay au retour reseau.
    // Le body peut etre une string (JSON REST), un FormData (upload Storage)
    // ou un Blob -- on les serialise au mieux pour IndexedDB.
    var _origFetch = window.fetch.bind(window);

    // Extrait le Blob image d'un body d'upload Storage (Blob/File direct, ou
    // 1re entree Blob d'un FormData). Sert a cacher la photo hors-ligne.
    function _extractImageBlob(body) {
        try {
            if (!body) return null;
            if (typeof Blob !== 'undefined' && body instanceof Blob) return body;
            if (typeof FormData !== 'undefined' && body instanceof FormData) {
                var it = body.entries();
                for (var p = it.next(); !p.done; p = it.next()) {
                    if (p.value[1] instanceof Blob) return p.value[1];
                }
            }
        } catch(_e) {}
        return null;
    }

    async function serializeBody(body) {
        if (!body) return { type: 'null', value: null };
        if (typeof body === 'string') return { type: 'string', value: body };
        if (body instanceof Blob) {
            return { type: 'blob', value: body, mime: body.type };
        }
        if (typeof FormData !== 'undefined' && body instanceof FormData) {
            // Serialise FormData en tableau d'entries (blobs inclus)
            var entries = [];
            var iter = body.entries();
            for (var pair = iter.next(); !pair.done; pair = iter.next()) {
                var key = pair.value[0], val = pair.value[1];
                if (val instanceof Blob) {
                    entries.push({ key: key, kind: 'blob', value: val,
                        filename: val.name || 'file', mime: val.type });
                } else {
                    entries.push({ key: key, kind: 'string', value: String(val) });
                }
            }
            return { type: 'formdata', value: entries };
        }
        // ArrayBuffer / URLSearchParams / autre: fallback string
        try { return { type: 'string', value: String(body) }; }
        catch(e) { return { type: 'null', value: null }; }
    }

    function deserializeBody(s) {
        if (!s || s.type === 'null') return null;
        if (s.type === 'string') return s.value;
        if (s.type === 'blob') return s.value;
        if (s.type === 'formdata') {
            var fd = new FormData();
            (s.value || []).forEach(function(e) {
                if (e.kind === 'blob') {
                    fd.append(e.key, e.value, e.filename);
                } else {
                    fd.append(e.key, e.value);
                }
            });
            return fd;
        }
        return null;
    }

    window.fetch = function(input, init) {
        init = init || {};
        var url = typeof input === 'string' ? input: (input.url || '');
        var method = (init.method || 'GET').toUpperCase();
        // Intercepter: REST mutations + Storage uploads (PUT/POST)
        var isRestMut = /supabase\.co\/rest\/v1\//.test(url) &&
                        (method === 'POST' || method === 'PATCH' || method === 'DELETE');
        var isStorageMut = /supabase\.co\/storage\/v1\//.test(url) &&
                           (method === 'POST' || method === 'PUT' || method === 'DELETE');
        if (!isRestMut && !isStorageMut) return _origFetch(input, init);

        // Si mode test hors-ligne force, simuler un echec reseau direct
        // (ne PAS lancer le fetch reel, eviter de spammer Supabase)
        var attempt;
        if (isForcedOffline()) {
            attempt = Promise.reject(new Error('forced-offline'));
        } else {
            attempt = _origFetch(input, init);
        }
        return attempt.catch(async function(err) {
            console.warn('[PWA Sync] Echec reseau, mise en queue:', method, url);
            // Identifiant lisible (nom du point pour REST, nom de fichier pour Storage)
            var summary = '';
            var parsedBody = null;
            try {
                if (isStorageMut) {
                    var fileMatch = /\/object\/[^\/]+\/(.+)$/.exec(url);
                    summary = fileMatch ? '[Photo] ' + decodeURIComponent(fileMatch[1]) : '[Photo]';
                } else if (init.body && typeof init.body === 'string') {
                    parsedBody = JSON.parse(init.body);
                    summary = parsedBody.name || parsedBody.nom || '';
                }
            } catch(e) {}

            // === Affichage immediat du point offline sur la carte ===
            // Pour les POST custom_features avec geometry Point, on cree un marker
            // visible (orange + badge "en attente") meme avant le sync Supabase.
            // L'utilisateur sait ainsi que son point a ete pris en compte.
            if (method === 'POST' && /\/rest\/v1\/custom_features\b/.test(url) && parsedBody && parsedBody.geometry) {
                try { addOfflineFeatureToMap(parsedBody); }
                catch(e) { console.warn('[PWA] Affichage offline echoue:', e); }
            }
            var bodySer = await serializeBody(init.body);

            // Normaliser headers: Headers object n'est PAS clonable par IndexedDB.
            // On le convertit en plain object pour eviter DataCloneError silencieux.
            var headersPlain = {};
            try {
                if (init.headers) {
                    if (typeof Headers !== 'undefined' && init.headers instanceof Headers) {
                        init.headers.forEach(function(v, k) { headersPlain[k] = v; });
                    } else if (Array.isArray(init.headers)) {
                        init.headers.forEach(function(pair) { headersPlain[pair[0]] = pair[1]; });
                    } else if (typeof init.headers === 'object') {
                        Object.keys(init.headers).forEach(function(k) {
                            var v = init.headers[k];
                            if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                                headersPlain[k] = String(v);
                            }
                        });
                    }
                }
            } catch(e) {
                console.warn('[PWA Sync] Normalisation headers:', e);
            }

            return dbAdd({
                url: url,
                method: method,
                headers: headersPlain,
                bodySer: bodySer,
                summary: summary,
                kind: isStorageMut ? 'storage' : 'rest',
                createdAt: Date.now(),
                attempts: 0
            }).then(function(insertedId) {
                console.log('[PWA Sync] Queue OK (id=' + insertedId + ') :', method, url.split('?')[0], 'summary=' + (summary || '(vide)'));
                updateQueueBadge();
                ensureQueuePolling();
                // Toast utilisateur: confirme visuellement que le point a ete mis en queue
                try {
                    if (method === 'POST' && /\/rest\/v1\/custom_features\b/.test(url)) {
                        showToast('Point en attente: ' + (summary || 'enregistre offline'), 3000);
                    } else if (isStorageMut && method === 'POST') {
                        showToast('Photo en attente de sync', 2500);
                    }
                } catch(_e) {}
                if ('serviceWorker' in navigator && 'SyncManager' in window) {
                    navigator.serviceWorker.ready.then(function(reg) {
                        return reg.sync.register('sync-queue');
                    }).catch(function(e) {
                        console.warn('[PWA Sync] Background Sync non dispo:', e.message);
                    });
                }
                // Pour les uploads Storage: retourner une fausse reponse avec
                // l'URL publique attendue, pour que le code appelant continue.
                if (isStorageMut && method === 'POST') {
                    var pathMatch = /\/object\/([^\/]+)\/(.+)$/.exec(url);
                    var fakeUrl = pathMatch ? url.replace('/object/', '/object/public/') : url;
                    // Mettre le Blob photo en cache sous l'URL publique: apercu
                    // <img> fonctionnel hors-ligne avant meme la synchro.
                    try {
                        var _imgBlob = _extractImageBlob(init.body);
                        if (_imgBlob && navigator.serviceWorker && navigator.serviceWorker.controller) {
                            navigator.serviceWorker.controller.postMessage({
                                type: 'CACHE_PHOTO', url: fakeUrl,
                                blob: _imgBlob, mime: _imgBlob.type || 'image/jpeg'
                            });
                        }
                    } catch(_e) { console.warn('[PWA] Cache photo offline echoue:', _e); }
                    return new Response(JSON.stringify({ Key: pathMatch ? pathMatch[2] : '', queued: true, offline: true, publicUrl: fakeUrl }),
                        { status: 202, headers: { 'Content-Type': 'application/json' } });
                }
                return new Response(JSON.stringify({ queued: true, offline: true }),
                    { status: 202, headers: { 'Content-Type': 'application/json' } });
            }).catch(function(dbErr) {
                // CRITIQUE: si dbAdd echoue, le point est perdu apres reload !
                // On informe explicitement l'utilisateur pour qu'il sache que sa modif
                // n'est PAS persistee (et qu'il puisse re-essayer en ligne).
                console.error('[PWA Sync] dbAdd ECHOUE:', dbErr, '— item:', { method: method, url: url, summary: summary });
                try {
                    showToast('Erreur: impossible de mettre en queue (' + (dbErr && dbErr.name ? dbErr.name: 'erreur') + '). Reessaye en ligne.', 7000);
                } catch(_e) {}
                // Retourner une 503 pour que le code appelant sache qu'il y a eu un probleme
                return new Response(JSON.stringify({ error: 'queue-failed', message: String(dbErr) }),
                    { status: 503, headers: { 'Content-Type': 'application/json' } });
            });
        });
    };

    // ===== Replay queue au retour online =====
    // Trie les items par ordre chronologique pour que les photos (storage POST)
    // soient envoyees AVANT le feature REST qui les reference. Pas de remap
    // d'URL pour l'instant: si une photo n'a pas pu etre uploadee au moment
    // de la creation, elle est uploadee plus tard mais le feature aura quand
    // meme la URL publique attendue (l'objet n'existait pas pendant le offline,
    // mais l'URL Supabase Storage est deterministe si on connait le chemin).
    var _replaying = false;
    async function replayQueue() {
        if (_replaying || isAppOffline()) return;
        _replaying = true;
        try {
            var items = await dbAll();
            items.sort(function(a, b) {
                // Storage avant rest pour le meme timestamp (uploads photos en premier)
                if (Math.abs(a.createdAt - b.createdAt) < 500) {
                    if (a.kind === 'storage' && b.kind !== 'storage') return -1;
                    if (b.kind === 'storage' && a.kind !== 'storage') return 1;
                }
                return a.createdAt - b.createdAt;
            });
            console.log('[PWA Sync] Replay: ' + items.length + ' operation(s)');
            for (var i = 0; i < items.length; i++) {
                var it = items[i];
                try {
                    var body = deserializeBody(it.bodySer);
                    var resp = await _origFetch(it.url, {
                        method: it.method,
                        headers: it.headers,
                        body: body
                    });
                    if (resp.ok || resp.status === 201 || resp.status === 204) {
                        await dbDel(it.id);
                        console.log('[PWA Sync] OK:', it.method, it.url.split('?')[0]);
                    } else if (resp.status >= 500 || resp.status === 429) {
                        console.warn('[PWA Sync] Server error ' + resp.status + ', reessai plus tard');
                        break;
                    } else {
                        console.warn('[PWA Sync] Drop (status ' + resp.status + ') :', it.method, it.url);
                        await dbDel(it.id);
                    }
                } catch (e) {
                    console.warn('[PWA Sync] Replay echoue (network), arret:', e);
                    break;
                }
            }
        } finally {
            _replaying = false;
            updateQueueBadge();
            // Si la queue est vide ou partiellement videe, nettoyer les markers
            // offline + recharger les features (recupere les vrais ID Supabase)
            dbAll().then(function(remaining) {
                if (remaining.length === 0) {
                    clearOfflineLayer();
                    if (typeof window.loadCustomFeatures === 'function') {
                        setTimeout(function() { window.loadCustomFeatures(); }, 300);
                    }
                }
            });
        }
    }

    // ===== Badge online/offline + queue =====
    function ensureBadge() {
        var b = document.getElementById('pwaStatusBadge');
        if (b) return b;
        b = document.createElement('div');
        b.id = 'pwaStatusBadge';
        // Position bas-gauche pour eviter le coin haut-droit (encombre: couches,
        // raster, fullscreen) et la popup de precision du LocateControl GPS.
        b.style.cssText =
            'position:fixed !important;bottom:10px !important;left:10px !important;' +
            'z-index:100050 !important;' +
            'display:flex !important;align-items:center;gap:6px;padding:5px 10px;' +
            'border-radius:14px;font:600 11px/1 var(--sans,Segoe UI,sans-serif);' +
            'background:rgba(255,255,255,0.95);box-shadow:0 1px 4px rgba(0,0,0,0.18);' +
            'cursor:pointer;user-select:none;pointer-events:auto;';
        b.title = 'Cliquer pour gerer le mode hors-ligne';
        b.onclick = openOfflineMenu;
        // Append a l'element fullscreen si actif, sinon body
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(b);
        return b;
    }

    // Bouton flottant "Position" juste au-dessus du badge en ligne/hors-ligne.
    function _ensurePosBtn() {
        var b = document.getElementById('pwaPosBtn');
        if (b) return b;
        b = document.createElement('button');
        b.id = 'pwaPosBtn';
        b.type = 'button';
        b.title = 'Position: partage et parcours';
        b.style.cssText =
            'position:fixed !important;bottom:46px !important;left:10px !important;' +
            'z-index:100050 !important;display:flex !important;align-items:center;gap:6px;' +
            'padding:6px 11px;border:none;border-radius:14px;font:600 11px/1 var(--sans,Segoe UI,sans-serif);' +
            'background:rgba(255,255,255,0.95);color:var(--ink2,#5a3a1a);box-shadow:0 1px 4px rgba(0,0,0,0.18);' +
            'cursor:pointer;user-select:none;pointer-events:auto !important;';
        if (!document.getElementById('pwaLivePulseStyle')) {
            var ps = document.createElement('style');
            ps.id = 'pwaLivePulseStyle';
            ps.textContent = '@keyframes pwaLivePulse{0%,100%{opacity:1}50%{opacity:.2}}';
            document.head.appendChild(ps);
        }
        b.innerHTML =
            '<span id="pwaPosDot" style="display:none;width:8px;height:8px;border-radius:50%;' +
            'background:#ff5252;pointer-events:none;flex:none;"></span>' +
            '<span id="pwaPosLbl" style="pointer-events:none;">Position</span>';
        // PAS de L.DomEvent.disableClickPropagation: il bloque le clic sur ce
        // petit bouton au-dessus de la carte (le badge marche sans, on s'aligne).
        b.onclick = function(e) { e.stopPropagation(); _togglePosMenu(); };
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(b);
        try { _liveUpdateIndicator(); } catch(_e) {}  // refleter l'etat live
        return b;
    }
    // Fenetre regroupant "Ma position" + "Parcours de marche",
    // ouverte depuis le bouton flottant Position.
    // Styles communs aux fenetres de menu (hors-ligne, position) : police et couleurs du panneau,
    // formes arrondies de la fenetre et des boutons, aucun bouton mis en avant par un fond ;
    // rubriques en noir, explications en gris (ni orange ni brun).
    var _FEN = (function () {
        var police = 'var(--sans,Segoe UI,sans-serif)';
        var bouton = 'display:block;width:100%;box-sizing:border-box;padding:10px 12px;margin:0;background:#fff;color:#262330;'
            + 'border:1px solid #aeb4b2;border-radius:6px;cursor:pointer;text-align:left;font:500 13px/1.3 ' + police + ';';
        return {
            boite: 'background:#fbfbfa;border-radius:10px;max-width:480px;width:100%;max-height:88vh;overflow-y:auto;'
                + 'padding:20px 22px;box-shadow:0 4px 24px rgba(0,0,0,0.3);box-sizing:border-box;font-family:' + police + ';',
            titre: 'margin:0;font:600 17px/1.3 ' + police + ';color:#262330;',
            fermer: 'background:none;border:none;font-size:22px;cursor:pointer;color:#8a7f76;line-height:1;padding:0 4px;',
            rubrique: 'font:600 12px/1.3 ' + police + ';color:#262330;margin:16px 0 6px 0;border-bottom:1px solid #e0e4e3;padding-bottom:4px;',
            bouton: bouton,
            actif: bouton + 'background:#eceeec;font-weight:600;',
            danger: bouton + 'color:#a3271c;',
            info: 'font:400 12px/1.5 ' + police + ';color:#8a7f76;background:none;padding:8px 0;margin-bottom:6px;border-bottom:1px solid #e0e4e3;'
        };
    })();

    function _togglePosMenu() {
        var ex = document.getElementById('pwaPosPanel');
        if (ex) { ex.remove(); return; }
        var m = document.createElement('div');
        m.id = 'pwaPosPanel';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:100060;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;' +
            'font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        var sectionTitle = _FEN.rubrique;
        var btnPrimary = _FEN.bouton;
        var btnSecondary = _FEN.bouton;
        // partage en direct en cours : le bouton est marque actif
        var liveStyle = _liveOn ? _FEN.actif : _FEN.bouton;
        m.innerHTML =
            '<div style="' + _FEN.boite + '">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">' +
            '<h2 style="' + _FEN.titre + '">Itin\u00E9raire et position</h2>' +
            '<button id="pwaPPClose" style="' + _FEN.fermer + '">&times;</button>' +
            '</div>' +
            '<div style="' + sectionTitle + '">Ma position</div>' +
            '<div style="display:flex;flex-direction:column;gap:6px;">' +
            '<button id="pwaPosA" style="' + btnPrimary + '">Publier ma position sur la carte</button>' +
            '<button id="pwaPosB" style="' + btnSecondary + '">Envoyer ma position (lien)</button>' +
            '<button id="pwaPosC" style="' + liveStyle + '">'
            + (_liveOn ? 'Arr\u00EAter le partage en direct' : 'Partager ma position en direct') + '</button>' +
            '</div>' +
            '<div style="' + sectionTitle + '">Parcours de marche</div>' +
            '<div style="display:flex;flex-direction:column;gap:6px;">' +
            '<button id="pwaPosTrk" style="' + btnPrimary + '">Enregistrer / consulter mes parcours</button>' +
            '</div>' +
            '<div style="' + sectionTitle + '">Analyse</div>' +
            '<div style="display:flex;flex-direction:column;gap:6px;">' +
            '<button id="pwaPosVS" style="' + btnSecondary + '">Champ de visibilit\u00E9 (MNT)</button>' +
            '</div>' +
            '</div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }
        function close() { m.remove(); }
        m.querySelector('#pwaPPClose').onclick = close;
        m.onclick = function(e) { if (e.target === m) close(); };
        m.querySelector('#pwaPosA').onclick = function() { close(); _shareMyPositionOnMap(); };
        m.querySelector('#pwaPosB').onclick = function() { close(); _shareMyPositionLink(); };
        m.querySelector('#pwaPosC').onclick = function() { close(); _liveToggle(); };
        m.querySelector('#pwaPosTrk').onclick = function() { close(); openTracksFeature(); };
        m.querySelector('#pwaPosVS').onclick = function() { close(); _vsManager(); };
    }

    // ============================================================
    //  Champ de visibilite (viewshed) "Pixscape-like" depuis un point:
    //  - planimetrique precis (par-echantillon + courbure terrestre)
    //  - secteur directionnel (azimut + ouverture)
    //  - vue tangentielle (panorama azimut x angle vertical, colore distance)
    //  - inter-visibilite : points proches projetes sur le panorama
    //  - sauvegarde de la vue liee au point
    //  Calcul cote navigateur via l'API altimetrie IGN (reseau requis).
    //  Approche web => approximation (resolution bornee par le budget API),
    //  pas un viewshed raster pixel-exact.
    // ============================================================
    var _vsLayer = null, _vsLast = null;
    var _vsShownLayers = {};  // id -> L.layerGroup (vues affichees simultanement)
    var VS_ALTI = 'https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json';
    // Serveurs de reperes (OpenStreetMap, API Overpass), essayes dans l'ordre puis une seconde fois :
    // le serveur principal refuse souvent (502, 406) et un miroir peut repondre "200" avec une
    // page d'erreur au lieu des donnees (constate le 2026-12-05).
    var VS_OVERPASS = ['https://overpass-api.de/api/interpreter',
                       'https://overpass.kumi.systems/api/interpreter',
                       'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
                       'https://overpass.private.coffee/api/interpreter'];
    var VS_R = 6371000, VS_K = 0.13;  // rayon terre + coeff refraction

    function _vsDest(lat, lon, distM, bearingDeg) {
        var br = bearingDeg * Math.PI / 180;
        var dLat = (distM * Math.cos(br)) / 111320;
        var dLon = (distM * Math.sin(br)) / (111320 * Math.cos(lat * Math.PI / 180));
        return [lat + dLat, lon + dLon];
    }
    function _vsBearing(lat, lon, lat2, lon2) {
        var dy = (lat2 - lat) * 111320;
        var dx = (lon2 - lon) * 111320 * Math.cos(lat * Math.PI / 180);
        var a = Math.atan2(dx, dy) * 180 / Math.PI;
        return (a + 360) % 360;
    }
    function _vsDist(lat, lon, lat2, lon2) {
        var dy = (lat2 - lat) * 111320;
        var dx = (lon2 - lon) * 111320 * Math.cos(lat * Math.PI / 180);
        return Math.sqrt(dx * dx + dy * dy);
    }
    function _vsCurv(d) { return (1 - VS_K) * d * d / (2 * VS_R); }  // chute (m)
    // Position du soleil (NOAA simplifie) -- azimut a partir du Nord, sens
    // horaire ; precision ~0.5 deg, suffisant pour caler une boussole.
    // alt < 0 = sous l'horizon (sera signale a l'utilisateur).
    // Calibrage par marche GPS: on echantillonne navigator.geolocation
    // jusqu'a ce que le deplacement atteigne ~15 m, on en deduit le cap.
    // Independant du magnetometre et du soleil ; precision ~5-15 deg
    // (limitee par la precision GPS, ~5 m en plein air).
    function _vsCalibrateByWalk(ov, onAligned) {
        var ph = document.createElement('div');
        ph.style.cssText = 'position:absolute;inset:46px 0 0 0;background:rgba(0,0,0,0.85);'
            + 'color:#fff;padding:18px;font:14px Segoe UI;z-index:12;display:flex;'
            + 'flex-direction:column;align-items:center;justify-content:flex-start;'
            + 'gap:8px;overflow:auto;';
        ph.innerHTML = '<div style="font-weight:700;font-size:15px;">'
            + 'Estimation du cap par GPS</div>'
            + '<div id="pwaWalkMsg" style="text-align:center;max-width:340px;'
            + 'opacity:0.9;font-size:12px;">Tenir le téléphone droit devant soi (caméra '
            + 'vers l\'avant) et marcher en ligne droite dans cette direction.</div>'
            + '<div style="font-size:42px;font-weight:700;color:#aef;margin-top:8px;" '
            + 'id="pwaWalkDist">0.0 m</div>'
            + '<div id="pwaWalkBar" style="width:80%;max-width:300px;height:6px;'
            + 'background:rgba(255,255,255,0.16);border-radius:3px;overflow:hidden;">'
            + '<div id="pwaWalkBarF" style="width:0%;height:100%;background:#4caf50;'
            + 'transition:width 0.3s;"></div></div>'
            + '<div id="pwaWalkLive" style="font-size:11px;opacity:0.75;">'
            + 'En attente du GPS…</div>'
            + '<button id="pwaWalkX" style="margin-top:16px;background:#eceeec;'
            + 'color:#262330;border:none;border-radius:6px;padding:8px 16px;'
            + 'cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Annuler</button>';
        ov.appendChild(ph);
        var first = null, watch = -1, done = false;
        var TARGET_M = 15;
        function stop(success, bearing) {
            done = true;
            if (watch !== -1) { try { navigator.geolocation.clearWatch(watch); } catch(_e){} }
            ph.remove();
            if (success) onAligned(bearing);
        }
        ph.querySelector('#pwaWalkX').onclick = function() { stop(false); };
        if (!navigator.geolocation) {
            ph.querySelector('#pwaWalkMsg').textContent = 'GPS indisponible sur cet appareil';
            return;
        }
        watch = navigator.geolocation.watchPosition(function(pos) {
            if (done) return;
            var c = pos.coords;
            var msg = ph.querySelector('#pwaWalkMsg');
            var live = ph.querySelector('#pwaWalkLive');
            // On attend une fix decemment precise pour fixer le point de depart
            if (!first) {
                if (c.accuracy != null && c.accuracy <= 25) {
                    first = { lat: c.latitude, lon: c.longitude };
                    msg.textContent = 'Marcher tout droit dans la direction où pointe le téléphone.';
                } else {
                    live.textContent = 'Attente d\'un point precis (±'
                        + (c.accuracy != null ? Math.round(c.accuracy) : '?') + ' m)…';
                    return;
                }
            }
            var d = _vsDist(first.lat, first.lon, c.latitude, c.longitude);
            ph.querySelector('#pwaWalkDist').textContent = d.toFixed(1) + ' m';
            ph.querySelector('#pwaWalkBarF').style.width =
                Math.min(100, (d / TARGET_M) * 100).toFixed(0) + '%';
            var liveTxt = 'precision GPS ±' + Math.round(c.accuracy || 0) + ' m';
            if (d >= 3) {
                var br = _vsBearing(first.lat, first.lon, c.latitude, c.longitude);
                liveTxt += ' · cap estime ' + Math.round(br) + '°';
            }
            live.textContent = liveTxt;
            if (d >= TARGET_M) {
                stop(true, _vsBearing(first.lat, first.lon, c.latitude, c.longitude));
            }
        }, function(err) {
            ph.querySelector('#pwaWalkMsg').textContent = 'GPS erreur: '
                + (err && err.message ? err.message: err);
        }, { enableHighAccuracy: true, maximumAge: 0, timeout: 60000 });
    }
    function _vsSunAzEl(date, lat, lon) {
        var rad = Math.PI / 180;
        var jd = date.getTime() / 86400000 + 2440587.5;
        var n = jd - 2451545.0;
        var L = ((280.460 + 0.9856474 * n) % 360 + 360) % 360;
        var g = (((357.528 + 0.9856003 * n) % 360 + 360) % 360) * rad;
        var lam = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * rad;
        var eps = (23.439 - 0.0000004 * n) * rad;
        var ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam));
        var dec = Math.asin(Math.sin(eps) * Math.sin(lam));
        var gmst_h = ((18.697374558 + 24.06570982441908 * n) % 24 + 24) % 24;
        var lst_deg = gmst_h * 15 + lon;
        var H = lst_deg * rad - ra;
        var phi = lat * rad;
        var x = -Math.cos(dec) * Math.sin(H);
        var y = Math.sin(dec) * Math.cos(phi) - Math.cos(dec) * Math.sin(phi) * Math.cos(H);
        var z = Math.sin(dec) * Math.sin(phi) + Math.cos(dec) * Math.cos(phi) * Math.cos(H);
        return {
            az: (Math.atan2(x, y) / rad + 360) % 360,
            alt: Math.atan2(z, Math.sqrt(x * x + y * y)) / rad
        };
    }

    function _vsDelay(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }
    // Altimetrie IGN par lots. Robuste au throttling: l'API renvoie 429
    // (Too Many Requests) quand les requetes s'enchainent trop vite -> on
    // respecte Retry-After / backoff exponentiel + petit espacement entre
    // lots, sinon le calcul echouait silencieusement (rien ne s'affichait).
    function _vsFetchElev(pts, onProgress) {
        // POST par GROS lots (1500 pts) -> tres peu de requetes: evite la
        // saturation de la passerelle IGN (504) et le throttling (429) sur
        // grand rayon. Repli automatique en GET (lots de 180) si le POST
        // n'est pas accepte (status method/format ou blocage reseau/CORS).
        var out = [], i = 0, MAXTRY = 7, postOk = true;
        out._manq = [];   // indices des points sans altitude (comptes a 0 m)
        var CH_POST = 1500, CH_GET = 180;
        function lonsLats(slice) {
            return [slice.map(function(p) { return p[1].toFixed(6); }).join('|'),
                    slice.map(function(p) { return p[0].toFixed(6); }).join('|')];
        }
        function doFetch(slice, attempt) {
            var usePost = postOk, ll = lonsLats(slice), req;
            if (usePost) {
                // POST JSON: l'IGN exige des valeurs en CHAINE (lon/lat
                // delimites, zonly:'true'). Verifie OK via Playwright.
                req = fetch(VS_ALTI, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ lon: ll[0], lat: ll[1],
                        resource: 'ign_rge_alti_wld', delimiter: '|', zonly: 'true' })
                });
            } else {
                req = fetch(VS_ALTI + '?lon=' + ll[0] + '&lat=' + ll[1]
                    + '&resource=ign_rge_alti_wld&delimiter=|&zonly=true');
            }
            return req.then(function(r) {
                if (r.ok) return r.json();
                // POST refuse (format/methode/charge/500) -> repli GET prouve.
                if (usePost && (r.status === 400 || r.status === 404 || r.status === 405
                        || r.status === 413 || r.status === 414 || r.status === 415
                        || r.status === 500 || r.status === 501)) {
                    var er = new Error('post-ko'); er.__switchGet = true; throw er;
                }
                // Passerelle saturee (429/502/503/504) : backoff + retry.
                if ((r.status === 429 || r.status >= 500) && attempt < MAXTRY) {
                    var ra = parseInt(r.headers.get('Retry-After'), 10);
                    var wait = (ra > 0 ? ra * 1000 : Math.min(15000, 800 * Math.pow(2, attempt)));
                    return _vsDelay(wait).then(function() { return doFetch(slice, attempt + 1); });
                }
                throw new Error('Altimetrie IGN HTTP ' + r.status
                    + (r.status === 429 ? ' (trop de requetes)'
                       : (r.status === 503 || r.status === 504)
                         ? ' (serveur IGN sature: reessayer ou reduire le rayon)' : ''));
            }).catch(function(e) {
                if (e && e.__switchGet) throw e;
                var net = /NetworkError|Failed to fetch|load failed|aborted/i.test(String(e && e.message));
                if (usePost && net) { var er2 = new Error('post-net'); er2.__switchGet = true; throw er2; }
                if (attempt < MAXTRY && net) {
                    return _vsDelay(Math.min(15000, 800 * Math.pow(2, attempt)))
                        .then(function() { return doFetch(slice, attempt + 1); });
                }
                throw e;
            });
        }
        function next() {
            if (i >= pts.length) return Promise.resolve(out);
            var ch = postOk ? CH_POST: CH_GET;
            var slice = pts.slice(i, i + ch);
            return doFetch(slice, 0).then(function(j) {
                var ev = (j && j.elevations) || [];
                // ALIGNEMENT STRICT: chaque lot doit fournir EXACTEMENT
                // slice.length altitudes. L'IGN peut en renvoyer moins/plus:
                // sans ce garde-fou, tout l'index se decale et les cibles
                // (points perso) recuperaient l'altitude d'un echantillon
                // lointain -> elles se retrouvaient "sur des cretes".
                for (var qi = 0; qi < slice.length; qi++) {
                    var z = ev[qi];
                    if (typeof z === 'number' && z > -1000) out.push(z);
                    else { out._manq.push(out.length); out.push(0); }
                }
                i += slice.length;
                if (onProgress) onProgress(Math.min(i, pts.length), pts.length);
                return (i < pts.length) ? _vsDelay(postOk ? 150 : 120).then(next) : out;
            }).catch(function(e) {
                if (e && e.__switchGet) { postOk = false; return next(); }  // re-decoupe en GET
                throw e;
            });
        }
        return next();
    }

    // Bandeau de progression FIXE pendant le calcul (remplace les toasts
    // ephemeres qui clignotaient a chaque lot d'altimetrie). Un seul element,
    // mis a jour sur place, retire en fin de calcul (succes ou echec).
    var _vsProgEl = null;
    function _vsProgShow(txt) {
        _vsProgHide();
        var d = document.createElement('div');
        d.id = 'pwaVSprog';
        d.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);'
            + 'z-index:100068;background:var(--ink2,#5a3a1a);color:#fff;padding:9px 16px;'
            + 'border-radius:20px;font:600 13px var(--sans,Segoe UI,sans-serif);'
            + 'box-shadow:0 2px 10px rgba(0,0,0,0.35);pointer-events:none;white-space:nowrap;';
        d.textContent = txt;
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement
            || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(d);
        _vsProgEl = d;
    }
    function _vsProgSet(txt) {
        if (_vsProgEl && _vsProgEl.isConnected) _vsProgEl.textContent = txt;
        else _vsProgShow(txt);
    }
    function _vsProgHide() {
        if (_vsProgEl) { try { _vsProgEl.remove(); } catch(_e) {} _vsProgEl = null; }
        var ex = document.getElementById('pwaVSprog');
        if (ex) { try { ex.remove(); } catch(_e) {} }
    }
    // Rendu net (pas de lissage) de l'imageOverlay: le navigateur interpole
    // l'image en bilineaire quand Leaflet l'agrandit -> mailles/trous floutes
    // et "combles" visuellement. On force un rendu pixelise pour garder le
    // grain et les vrais trous fideles a tout zoom.
    function _vsInjectOverlayStyle() {
        if (document.getElementById('pwaVSoverlayCss')) return;
        var s = document.createElement('style');
        s.id = 'pwaVSoverlayCss';
        s.textContent = '.pwa-vs-overlay{image-rendering:pixelated;'
            + 'image-rendering:-moz-crisp-edges;image-rendering:crisp-edges;}';
        (document.head || document.documentElement).appendChild(s);
    }
    // Place une etiquette en evitant le chevauchement avec celles deja
    // posees (rects). Teste plusieurs positions autour du point ; si aucune
    // n'est libre, l'etiquette est masquee (le point/marqueur reste).
    function _vsPlaceLabel(ctx, rects, mx, my, text, font, fg, W, H) {
        ctx.font = font;
        var tw = ctx.measureText(text).width, th = 12, pad = 2, MG = 3;
        // Candidates classees du PLUS PRES du point au plus loin (l'etiquette
        // reste collee au point -> on ne le percoit plus "plus haut").
        var cands = [
            [mx + 7, my + 4], [mx - tw - 9, my + 4],
            [mx + 7, my - 5], [mx - tw - 9, my - 5],
            [mx - tw / 2, my + 13], [mx - tw / 2, my - 11],
            [mx + 7, my + 15], [mx - tw - 9, my + 15],
            [mx + 7, my - 16], [mx - tw - 9, my - 16],
            [mx - tw / 2, my + 24], [mx - tw / 2, my - 22]
        ];
        for (var i = 0; i < cands.length; i++) {
            var lx = Math.max(2, Math.min(W - tw - 4, cands[i][0]));
            var ly = Math.max(11, Math.min(H - 3, cands[i][1]));
            var r = { x1: lx - pad, y1: ly - th + 1, x2: lx + tw + pad, y2: ly + 3 };
            var hit = false;
            for (var k = 0; k < rects.length; k++) {
                var o = rects[k];
                if (!(r.x2 + MG < o.x1 || r.x1 - MG > o.x2
                      || r.y2 + MG < o.y1 || r.y1 - MG > o.y2)) { hit = true; break; }
            }
            if (hit) continue;
            rects.push(r);
            if (Math.abs((lx + tw / 2) - mx) > 14 || Math.abs(ly - my) > 14) {
                ctx.strokeStyle = 'rgba(0,0,0,0.28)'; ctx.lineWidth = 1;
                ctx.beginPath(); ctx.moveTo(mx, my);
                ctx.lineTo(mx < lx ? lx - 1 : lx + tw + 1, ly - 4); ctx.stroke();
            }
            ctx.fillStyle = 'rgba(255,255,255,0.84)';
            ctx.fillRect(r.x1, r.y1, r.x2 - r.x1, r.y2 - r.y1);
            ctx.fillStyle = fg; ctx.fillText(text, lx, ly);
            return true;
        }
        return false;
    }
    // Tri par distance croissante: les points PROCHES sont etiquetes en
    // priorite ; les lointains perdent leur libelle si la zone est saturee.
    function _vsByDist(a, b) { return (a.dist || 0) - (b.dist || 0); }
    // Couleur d'un point selon sa distance (effet de profondeur, meme echelle
    // que les reliefs/curseur) : proche = teinte vive de la categorie,
    // loin = estompe/pale. La forme garde l'identite (cercle/triangle/losange).
    // Categorie d'affichage d'un repere OSM (res.peaks) selon sa nature:
    // col / village / lac ont leur propre icone ; tout le reste = sommet.
    function _vsKind(nature) {
        return nature === 'col' ? 'col'
             : nature === 'village' ? 'village'
             : nature === 'water' ? 'lac'
             : nature === 'vallee' ? 'vallee'
             : nature === 'grotte' ? 'grotte'
             : nature === 'rocher' ? 'rocher'
             : nature === 'cap' ? 'cap'
             : nature === 'river' ? 'river' : 'peak';
    }
    // Eclaircit une couleur hex (#rrggbb) vers un gris clair: version
    // "estompee" d'une teinte de categorie.
    function _vsPale(hex) {
        var r = parseInt(hex.slice(1, 3), 16);
        var g = parseInt(hex.slice(3, 5), 16);
        var b = parseInt(hex.slice(5, 7), 16);
        function m(c) { return Math.round(c + (205 - c) * 0.45); }
        return 'rgb(' + m(r) + ',' + m(g) + ',' + m(b) + ')';
    }
    // Couleur d'un repere OSM sur la carte planimetrique 2D (pastilles
    // _vsLayer). Une couleur par categorie ; hors champ de vision (masque)
    // -> meme teinte mais PALE, pour rester reconnaissable (au lieu d'un
    // gris uniforme qui effacait la categorie).
    function _vsPeakDotCol(p) {
        var k = _vsKind(p && p.nature);
        var full = k === 'col' ? '#6f5f96' : k === 'village' ? '#b5342b'
                 : k === 'lac' ? '#2f7fa0' : k === 'river' ? '#2f9a90'
                 : k === 'vallee' ? '#5f7f4e' : k === 'grotte' ? '#4d4d57'
                 : k === 'rocher' ? '#8c7b6b' : k === 'cap' ? '#3f6f8f' : '#8a5a2b';
        return (p && p.visible) ? full: _vsPale(full);
    }
    function _vsPeakGlyph(nature) {
        var k = _vsKind(nature);
        return k === 'col' ? '∨' : k === 'village' ? '⌂'
             : k === 'lac' ? '≈' : k === 'river' ? '~'
             : k === 'vallee' ? '∪' : k === 'grotte' ? '∩'
             : k === 'rocher' ? '◊' : k === 'cap' ? '›' : '▲';
    }
    function _vsPtCol(kind, dist, R) {
        var t = Math.max(0, Math.min(1, (dist || 0) / (R || 1)));
        function mix(a, b) { return Math.round(a + (b - a) * t); }
        if (kind === 'peak')
            return 'rgb(' + mix(120, 172) + ',' + mix(70, 160) + ',' + mix(20, 150) + ')';
        if (kind === 'patri')
            return 'rgb(' + mix(214, 200) + ',' + mix(20, 165) + ',' + mix(120, 190) + ')';
        if (kind === 'col')       // violet ardoise
            return 'rgb(' + mix(111, 170) + ',' + mix(97, 160) + ',' + mix(150, 196) + ')';
        if (kind === 'village')   // rouge brique
            return 'rgb(' + mix(190, 212) + ',' + mix(56, 150) + ',' + mix(46, 142) + ')';
        if (kind === 'lac')       // bleu
            return 'rgb(' + mix(47, 150) + ',' + mix(127, 186) + ',' + mix(176, 212) + ')';
        if (kind === 'river')     // turquoise
            return 'rgb(' + mix(38, 150) + ',' + mix(150, 200) + ',' + mix(150, 198) + ')';
        if (kind === 'vallee')    // vert mousse
            return 'rgb(' + mix(95, 165) + ',' + mix(127, 180) + ',' + mix(78, 160) + ')';
        if (kind === 'grotte')    // gris anthracite
            return 'rgb(' + mix(77, 160) + ',' + mix(77, 160) + ',' + mix(87, 168) + ')';
        if (kind === 'rocher')    // taupe
            return 'rgb(' + mix(140, 190) + ',' + mix(123, 180) + ',' + mix(107, 170) + ')';
        if (kind === 'cap')       // bleu ardoise
            return 'rgb(' + mix(63, 150) + ',' + mix(111, 175) + ',' + mix(143, 200) + ')';
        return 'rgb(' + mix(20, 150) + ',' + mix(150, 182) + ',' + mix(60, 172) + ')';
    }
    function _vsPtR(dist, R) {
        var t = Math.max(0, Math.min(1, (dist || 0) / (R || 1)));
        return 6.5 - 3 * t;   // proche ~6.5 px -> loin ~3.5 px
    }
    // Marqueur Patrimoine sur la carte 2D: losange (forme differente des
    // sommets qui sont des cercles), couleur rose.
    function _vsDiamondIcon(color) {
        return L.divIcon({
            className: 'pwa-vs-diamond',
            html: '<div style="width:11px;height:11px;background:' + color
                + ';border:2px solid #fff;transform:rotate(45deg);'
                + 'box-shadow:0 0 2px rgba(0,0,0,0.45);"></div>',
            iconSize: [17, 17], iconAnchor: [8, 8]
        });
    }

    // Vue CAMERA (realite augmentee legere) : flux camera arriere + cap
    // boussole + overlay approximatif des elements visibles (sommets,
    // patrimoine, points perso) + liste du secteur pointe. Calage indicatif
    // (boussole/FOV web imprecis) : sert a identifier, pas a viser au degre.
    function _vsCameraView(res, opts) {
        opts = opts || {};
        var items = [];
        // Construit (ou reconstruit) la liste des elements visibles depuis
        // res, EN PLACE (items.length = 0). Les sommets OSM et le patrimoine
        // arrivent en ASYNCHRONE apres le calcul: si la vue camera s'ouvre
        // tot (mode auto-cam depuis le GPS), res.peaks / res.patrimoine sont
        // encore vides -> on rafraichit via res._setCamItems quand ils
        // arrivent. La boucle de rendu lit items a chaque frame, donc muter
        // le tableau en place suffit a mettre l'overlay AR a jour.
        // Filtre par categorie: l'utilisateur choisit ce qu'il affiche
        // (sommets / cols / villages / lacs / patrimoine / mes points).
        // Etat memorise en localStorage. catShow[k] === false -> masque.
        var catShow = { peak: true, col: true, village: true, lac: true,
                        river: true, vallee: true, grotte: true, rocher: true, cap: true, patri: true, cible: true };
        try {
            var _cs = JSON.parse(localStorage.getItem('pwaVScamCats') || '{}');
            Object.keys(catShow).forEach(function(k) {
                if (_cs[k] === false) catShow[k] = false;
            });
        } catch(_e) {}
        function buildItems() {
            items.length = 0;
            (res.peaks || []).forEach(function(p) {
                if (!p.visible) return;
                var k = _vsKind(p.nature);
                if (catShow[k] === false) return;
                items.push({ name: p.name, bearing: p.bearing, ang: p.ang,
                    dist: p.dist, kind: k, elev: p.elev, lat: p.lat, lon: p.lon });
            });
            (res.patrimoine || []).forEach(function(p) {
                if (!p.visible || catShow.patri === false) return;
                items.push({ name: p.name, bearing: p.bearing, ang: p.ang,
                    dist: p.dist, kind: 'patri', lat: p.lat, lon: p.lon });
            });
            (res.targets || []).forEach(function(t) {
                if (!t.visible || catShow.cible === false) return;
                items.push({ name: t.name, bearing: t.bearing, ang: t.ang,
                    dist: t.dist, kind: 'cible', lat: t.lat, lon: t.lon });
            });
        }
        // Compte les elements visibles par categorie, INDEPENDAMMENT du filtre
        // (pour afficher "Sommets 12" meme si la categorie est masquee).
        function catCounts() {
            var c = { peak: 0, col: 0, village: 0, lac: 0, river: 0, vallee: 0, grotte: 0, rocher: 0, cap: 0, patri: 0, cible: 0 };
            // _tot : tout ce qui a ete recu dans le rayon, visible ou masque, pour afficher "2 / 7"
            var tot = {};
            (res.peaks || []).forEach(function(p) { var kk = _vsKind(p.nature); tot[kk] = (tot[kk] || 0) + 1; if (p.visible) c[kk]++; });
            (res.patrimoine || []).forEach(function(p) { tot.patri = (tot.patri || 0) + 1; if (p.visible) c.patri++; });
            (res.targets || []).forEach(function(t) { tot.cible = (tot.cible || 0) + 1; });
            c._tot = tot;
            (res.targets || []).forEach(function(t) { if (t.visible) c.cible++; });
            return c;
        }
        buildItems();
        var R = res.radiusM || 1;
        function dTxt(d) {
            return d >= 1000 ? (d / 1000).toFixed(d >= 10000 ? 0 : 1) + ' km'
                : Math.round(d) + ' m';
        }
        function card(az) {
            return ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'][Math.round(((az % 360) / 45)) % 8];
        }
        var ov = document.createElement('div');
        ov.style.cssText = 'position:fixed;inset:0;z-index:100085;background:#000;'
            + 'font-family:var(--sans,Segoe UI,sans-serif);overflow:hidden;';
        var video = document.createElement('video');
        video.setAttribute('playsinline', ''); video.muted = true; video.autoplay = true;
        video.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;'
            + 'object-fit:cover;background:#111;';
        var canvas = document.createElement('canvas');
        canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;'
            + 'pointer-events:none;';
        var hud = document.createElement('div');
        hud.id = 'pwaCamHud';
        hud.style.cssText = 'position:absolute;top:0;left:0;right:0;z-index:20;'
            + 'display:flex;align-items:center;gap:10px;padding:8px 12px;color:#fff;'
            + 'background:linear-gradient(rgba(0,0,0,0.55),rgba(0,0,0,0));font:600 14px var(--sans,Segoe UI,sans-serif);';
        hud.innerHTML = '<span id="pwaCamCap">Cap —</span>'
            + '<span id="pwaCamOff" style="font-weight:400;font-size:11px;opacity:0.9;'
            + 'display:none;background:rgba(255,255,255,0.16);padding:2px 6px;border-radius:4px;"></span>'
            + '<button id="pwaCamMin" title="Decaler -1deg" style="background:rgba(255,255,255,0.16);'
            + 'color:#fff;border:1px solid rgba(255,255,255,0.4);border-radius:6px;padding:4px 8px;'
            + 'cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">−1°</button>'
            + '<button id="pwaCamPlus" title="Decaler +1deg" style="background:rgba(255,255,255,0.16);'
            + 'color:#fff;border:1px solid rgba(255,255,255,0.4);border-radius:6px;padding:4px 8px;'
            + 'cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">+1°</button>'
            + '<span id="pwaCamHudSpacer" style="flex:1"></span>'
            + '<button id="pwaCamRelief" title="Superposer la silhouette du relief calcule" '
            + 'style="background:rgba(255,255,255,0.16);color:#fff;border:1px solid rgba(255,255,255,0.4);'
            + 'border-radius:6px;padding:6px 10px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Relief</button>'
            + '<button id="pwaCamAuto" title="Affiner automatiquement le cap en comparant la silhouette MNT aux contours du paysage reel (detection du sky/relief)" '
            + 'style="background:rgba(255,255,255,0.16);color:#fff;border:1px solid rgba(255,255,255,0.4);'
            + 'border-radius:6px;padding:6px 10px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Affiner</button>'
            + '<button id="pwaCamCal" style="background:rgba(255,255,255,0.16);color:#fff;'
            + 'border:1px solid rgba(255,255,255,0.4);border-radius:6px;padding:6px 10px;'
            + 'cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Calibrer</button>'
            + '<button id="pwaCamXR" title="Mode AR stabilise (Android Chrome)" '
            + 'style="display:none;background:rgba(255,255,255,0.16);color:#fff;border:1px solid rgba(255,255,255,0.4);'
            + 'border-radius:6px;padding:6px 10px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">AR</button>'
            + '<button id="pwaCamCat" title="Choisir les categories de reperes affichees" '
            + 'style="background:rgba(255,255,255,0.16);color:#fff;'
            + 'border:1px solid rgba(255,255,255,0.4);border-radius:6px;padding:6px 10px;'
            + 'cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Filtres</button>'
            + '<button id="pwaCamList" style="background:rgba(255,255,255,0.16);color:#fff;'
            + 'border:1px solid rgba(255,255,255,0.4);border-radius:6px;padding:6px 10px;'
            + 'cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Liste</button>'
            + '<button id="pwaCamPhoto" title="Prendre une photo de la vue" '
            + 'style="background:#fff;color:#1a2530;border:none;border-radius:50%;'
            + 'width:36px;height:36px;cursor:pointer;padding:0;'
            + 'display:inline-flex;align-items:center;justify-content:center;'
            + 'box-shadow:0 2px 6px rgba(0,0,0,0.4);">'
            + '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" '
            + 'stroke="currentColor" stroke-width="2" stroke-linejoin="round">'
            + '<path d="M 4 7 L 8 7 L 9.5 5 L 14.5 5 L 16 7 L 20 7 Q 21 7 21 8 L 21 18 '
            + 'Q 21 19 20 19 L 4 19 Q 3 19 3 18 L 3 8 Q 3 7 4 7 Z"/>'
            + '<circle cx="12" cy="13" r="3.5"/></svg></button>'
            + '<button id="pwaCamX" style="background:#fff;color:#262330;border:1px solid #aeb4b2;'
            + 'border-radius:6px;padding:6px 12px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Fermer</button>';
        var manual = document.createElement('div');
        manual.style.cssText = 'position:absolute;top:46px;left:0;right:0;display:none;'
            + 'z-index:10;padding:6px 12px;color:#fff;background:rgba(0,0,0,0.4);'
            + 'font:600 11px var(--sans,Segoe UI,sans-serif);';
        manual.innerHTML = 'Boussole indisponible, direction manuelle : '
            + '<span id="pwaCamMv">0</span>°<br>'
            + '<input type="range" id="pwaCamM" min="0" max="359" value="0" style="width:100%;">';
        var list = document.createElement('div');
        list.style.cssText = 'position:absolute;left:0;right:0;bottom:0;max-height:42vh;'
            + 'z-index:10;overflow-y:auto;background:rgba(0,0,0,0.62);color:#fff;'
            + 'padding:8px 10px;font:13px Segoe UI;display:none;';
        // Mini-carte: vraie carte Leaflet (tuiles OSM/OpenTopo) + perimetre
        // de visibilite + points visibles + overlay canvas pour FOV/Nord.
        var miniMap = document.createElement('div');
        miniMap.title = 'Toucher un point visible pour caler le cap dessus';
        // z-index:3 : la mini-carte reste au-dessus du flux camera/overlay
        // mais PASSE DERRIERE tous les panneaux/menus (manual 10, list 10,
        // calibPane 4, modal Calibrer 12, marche GPS 12, hud 20) pour ne
        // pas gener leur lecture quand ils sont ouverts.
        miniMap.style.cssText = 'position:absolute;bottom:12px;left:12px;width:180px;'
            + 'height:180px;z-index:3;border-radius:14px;overflow:hidden;'
            + 'box-shadow:0 3px 12px rgba(0,0,0,0.6);'
            + 'border:2px solid rgba(255,255,255,0.55);';
        var miniLeafDiv = document.createElement('div');
        // z-index:0 -> miniLeafDiv cree son propre contexte d'empilement, donc
        // les panes Leaflet (tiles 200, overlay 400, marker 600, popup 700) ne
        // debordent PAS au-dessus de miniOverlay (le secteur FOV / direction)
        // ni des boutons zoom. Sinon le FOV est masque par les tuiles.
        miniLeafDiv.style.cssText = 'position:absolute;inset:0;z-index:0;background:#202833;';
        var miniOverlay = document.createElement('canvas');
        miniOverlay.width = 360; miniOverlay.height = 360;
        miniOverlay.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;'
            + 'pointer-events:none;';
        // Boutons +/- pour zoomer/dezoomer dans la mini-carte (le drag reste
        // bloque pour garder l'observateur au centre).
        var zoomCtrl = document.createElement('div');
        zoomCtrl.style.cssText = 'position:absolute;top:6px;right:6px;display:flex;'
            + 'flex-direction:column;gap:2px;z-index:7;';
        function makeZb(txt) {
            var b = document.createElement('button');
            b.textContent = txt;
            b.style.cssText = 'width:28px;height:28px;border:1px solid rgba(255,255,255,0.4);'
                + 'background:rgba(20,28,40,0.82);color:#fff;cursor:pointer;'
                + 'border-radius:5px;font:bold 18px system-ui,sans-serif;'
                + 'line-height:1;padding:0;display:flex;align-items:center;'
                + 'justify-content:center;box-shadow:0 1px 3px rgba(0,0,0,0.5);';
            return b;
        }
        var zInBtn = makeZb('+');
        var zOutBtn = makeZb('−');
        zoomCtrl.appendChild(zInBtn);
        zoomCtrl.appendChild(zOutBtn);
        miniMap.appendChild(miniLeafDiv);
        miniMap.appendChild(miniOverlay);
        miniMap.appendChild(zoomCtrl);
        // Bandeau de calage par perspective (visible seulement en mode calage).
        // left:155px pour ne pas recouvrir la mini-carte (toujours visible).
        var calibPane = document.createElement('div');
        calibPane.id = 'pwaCamCalibPane';
        calibPane.style.cssText = 'position:absolute;left:155px;right:0;bottom:0;'
            + 'background:linear-gradient(rgba(0,0,0,0),rgba(20,18,28,0.88));'
            + 'color:#fff;padding:14px 16px 16px;font:13px Segoe UI;display:none;'
            + 'z-index:4;';
        ov.appendChild(video); ov.appendChild(canvas); ov.appendChild(hud);
        ov.appendChild(manual); ov.appendChild(list); ov.appendChild(calibPane);
        ov.appendChild(miniMap);
        var fe = document.fullscreenElement || document.webkitFullscreenElement;
        (fe && !fe.contains(document.body) ? fe: document.body).appendChild(ov);
        // Masque les controles de la carte (recherche/loupe, boutons
        // flottants, gestion rasters, badge en ligne, position, zoom
        // Leaflet...) tant que la vue camera est ouverte: ils passaient
        // PAR-DESSUS le flux camera et genaient la visibilite. Rend aussi le
        // HUD adaptatif : il s'enroule et se compacte en portrait, pour que
        // la vue camera soit utilisable telephone tenu a la verticale.
        // Style retire a la fermeture (close()).
        var camStyle = document.createElement('style');
        camStyle.id = 'pwaCamStyle';
        camStyle.textContent =
            '#searchContainer,#floatingButtons,#lexiquePanel,#rasterMgrBtn,'
          + '#panelToggle,#pwaStatusBadge,#pwaPosBtn,.leaflet-control-container'
          + '{display:none !important;}'
          + '#pwaCamHud{flex-wrap:wrap !important;}'
          + '@media (orientation:portrait){'
          + '#pwaCamHud{gap:6px !important;padding:6px 8px !important;}'
          + '#pwaCamHud button:not(#pwaCamPhoto)'
          + '{padding:5px 9px !important;font-size:11px !important;}'
          + '#pwaCamHudSpacer{display:none !important;}'
          + '#pwaCamCalibPane{left:0 !important;}'
          + '}';
        document.head.appendChild(camStyle);
        // Init Leaflet une fois le conteneur dans le DOM (sinon size=0)
        setTimeout(function() { if (!dead) initMiniMap(); }, 30);
        // Rafraichissement appele par l'enrichissement asynchrone (sommets
        // OSM + patrimoine) quand il arrive APRES l'ouverture de la vue
        // (cas auto-cam) : rebatit items + marqueurs mini-carte + overlay AR.
        res._setCamItems = function() {
            if (dead) return;
            buildItems();
            placeMiniItems();
            if (catPane && catPane.style.display !== 'none') renderCatPane();
            tick();
        };

        var rawHeading = 0, heading = 0, pitch = 0, haveHeading = false;
        var stream = null, raf = 0, dead = false;
        // Lissage du cap: moyenne mobile sur (cos, sin) pour gerer le saut
        // 359 -> 0 sans clignotement. SMOOTH ~ poids du nouvel echantillon
        // (0.12 = lag ~8 frames a 60 Hz, ~130 ms, confortable a l'oeil).
        var smX = null, smY = null, smPitch = null;
        var SMOOTH = 0.12, SMOOTH_PITCH = 0.18;
        function smoothHeading(h) {
            var r = h * Math.PI / 180;
            var nx = Math.cos(r), ny = Math.sin(r);
            if (smX == null) { smX = nx; smY = ny; }
            else { smX = smX * (1 - SMOOTH) + nx * SMOOTH;
                   smY = smY * (1 - SMOOTH) + ny * SMOOTH; }
            return (Math.atan2(smY, smX) * 180 / Math.PI + 360) % 360;
        }
        // Hysteresis sur le cap affiche: ne reaffiche le degre rond
        // que si l'ecart au precedent depasse 1.2 deg (sinon flicker).
        var lastShownCap = null;
        // Decalage de cap (calibrage) : appris quand l'utilisateur pointe un
        // element connu, persiste en localStorage pour la session suivante.
        var headingOffset = 0;
        try { headingOffset = parseFloat(localStorage.getItem('pwaCamHeadOff')) || 0; } catch(_e) {}
        function saveOff() {
            // En mode XR, ARCore part d'un yaw arbitraire: l'offset ne
            // s'applique qu'a cette session, on ne le persiste pas en
            // localStorage (ce serait du bruit pour la prochaine session).
            // En mode magneto, on sauvegarde -> calibration durable.
            if (typeof xrSession === 'undefined' || !xrSession) {
                try { localStorage.setItem('pwaCamHeadOff', String(headingOffset)); } catch(_e) {}
            }
            var oe = hud.querySelector('#pwaCamOff');
            if (oe) {
                if (Math.abs(headingOffset) < 0.5) { oe.style.display = 'none'; oe.textContent = ''; }
                else {
                    oe.style.display = 'inline-block';
                    oe.textContent = (headingOffset > 0 ? '+' : '') + headingOffset.toFixed(1) + '°';
                }
            }
        }
        function applyOffset() {
            heading = ((rawHeading + headingOffset) % 360 + 360) % 360;
        }
        var hfov = 63;                                   // champ camera arriere ~estime (repli)
        // CHAMP REEL A L'ECRAN (2026-12-05). L'image de la camera est affichee en "cover" : elle
        // est agrandie puis rognee pour remplir l'ecran. Le champ visible en largeur depend donc
        // de la forme du flux video et de celle de l'ecran ; en portrait il est bien plus etroit
        // que 63 deg. On le calcule a partir du champ du GRAND cote du capteur (objectif principal
        // d'un telephone, environ 26 mm equivalent) et des dimensions reelles du flux.
        var HFOV_GRAND_COTE = 68, hfovFlux = 0;
        // ROULIS (2026-12-06) : telephone penche sur le cote. L'angle, en degres, dont la verticale
        // du monde apparait tournee a l'ecran ; le relief, l'horizon et les reperes sont tournes
        // d'autant. Calcule en portrait seulement (Android), borne a 25 deg, lisse.
        var roulis = 0;
        // facteur de focale appris par le calage sur l'horizon (1 = objectif suppose), et
        // correction d'inclinaison (deg) ajoutee a celle du capteur
        var focaleCor = 1, pitchOff = 0;
        try {
            var _fc = parseFloat(localStorage.getItem('pwaVScamFocale'));
            if (isFinite(_fc) && _fc >= 0.7 && _fc <= 1.5) focaleCor = _fc;
        } catch(_e) {}
        function majChamp() {
            if (typeof xrSession !== 'undefined' && xrSession) return;   // ARCore donne son propre champ
            var vw = video.videoWidth, vh = video.videoHeight, cw = ov.clientWidth, ch = ov.clientHeight;
            if (!vw || !vh || !cw || !ch) return;
            var fFlux = (Math.max(vw, vh) / 2) / Math.tan((HFOV_GRAND_COTE / 2) * Math.PI / 180) * focaleCor;
            var ech = Math.max(cw / vw, ch / vh);
            hfov = 2 * Math.atan((cw / 2) / (fFlux * ech)) * 180 / Math.PI;
            hfovFlux = 2 * Math.atan((vw / 2) / fFlux) * 180 / Math.PI;
            try { ov.setAttribute('data-champ', hfov.toFixed(1)); } catch(_e) {}
        }
        // le flux video n'annonce ses dimensions qu'apres son demarrage, et elles changent quand
        // le telephone pivote : on recalcule alors le champ et on redessine
        ['loadedmetadata', 'resize'].forEach(function(evn) {
            video.addEventListener(evn, function() { majChamp(); try { schedule(); } catch(_e) {} });
        });
        // Cap des dernieres secondes, pour caler sur une visee stable et non sur l'instant du toucher.
        var capsRecents = [];
        var capsTimer = setInterval(function() {
            if (dead) { clearInterval(capsTimer); return; }
            if (!haveHeading) return;
            capsRecents.push([Date.now(), rawHeading]);
            if (capsRecents.length > 40) capsRecents.shift();
        }, 60);
        // moyenne circulaire du cap entre 1 s et 0,15 s AVANT maintenant (le toucher fait bouger
        // le telephone : on ecarte le dernier instant). Repli : le cap courant.
        function capStable() {
            var t = Date.now(), sx = 0, sy = 0, nb = 0;
            capsRecents.forEach(function(c) {
                if (t - c[0] > 1000 || t - c[0] < 150) return;
                sx += Math.cos(c[1] * Math.PI / 180); sy += Math.sin(c[1] * Math.PI / 180); nb++;
            });
            if (nb < 4) return rawHeading;
            return (Math.atan2(sy, sx) * 180 / Math.PI + 360) % 360;
        }
        function sizeCanvas() {
            canvas.width = ov.clientWidth; canvas.height = ov.clientHeight;
        }
        sizeCanvas();
        // Icones SVG (Path2D) : units centrees sur (0,0), echelle ~20px.
        // Genere a partir de chemins SVG, plus reconnaissables et propres
        // que les triangles/losanges canvas. Scale = rr / 10 a l'utilisation.
        // Pin teardrop partage par toutes les categories. Centre bulbe: (0,-8)
        // rayon utile ~7. Le pictogramme blanc est dessine par-dessus.
        var PIN_PATH = new Path2D(
            'M 0 13 C 0 13 -10 -3 -10 -9 C -10 -14.5 -5.5 -17 0 -17 '
          + 'C 5.5 -17 10 -14.5 10 -9 C 10 -3 0 13 0 13 Z');
        var PIN_SHADOW = new Path2D();
        PIN_SHADOW.ellipse(0, 14, 6, 2, 0, 0, 2 * Math.PI);
        // Palette terre/sable
        // [topGradient, bottomGradient]
        var PIN_COLORS = {
            peak:    ['#d47540', '#8a4220'],   // brun sienne
            patri:   ['#eebd55', '#a07820'],   // ocre
            cible:   ['#6a83a0', '#2e4256'],   // ardoise
            col:     ['#9a86c8', '#5f5286'],   // violet ardoise
            village: ['#d9544a', '#9c2e25'],   // rouge brique
            lac:     ['#5aa8d8', '#2c6f9e'],   // bleu
            river:   ['#48bcbc', '#1c7575'],   // turquoise
            vallee:  ['#7fa06a', '#44603a'],   // vert mousse
            grotte:  ['#7d7d8a', '#3a3a44'],   // gris anthracite
            rocher:  ['#a8937f', '#5e5042'],   // taupe
            cap:     ['#5f8fb0', '#2b5270']    // bleu ardoise
        };
        // 9 pictogrammes: sommet + 7 patrimoine + cible.
        // Chaque entree : white = Path2D fill blanc, dark = Path2D fill couleur kind
        // (pour les ouvertures, meurtrieres, etc.)
        function P(d) { return new Path2D(d); }
        var PICTOS = {
            // vallee : un V ouvert ; grotte : une arche et son ouverture
            vallee: {
                white: P('M -6.5 -12.5 L -3.6 -12.5 L 0 -6.4 L 3.6 -12.5 L 6.5 -12.5 L 0 -2 Z'),
                dark:  P('M -0.9 -3.6 L 0 -2 L 0.9 -3.6 Z')
            },
            grotte: {
                white: P('M -6 -2 L -6 -8 Q -6 -13 0 -13 Q 6 -13 6 -8 L 6 -2 Z'),
                dark:  P('M -2.8 -2 L -2.8 -6.5 Q -2.8 -9.4 0 -9.4 Q 2.8 -9.4 2.8 -6.5 L 2.8 -2 Z')
            },
            // rocher : un bloc a pans coupes ; cap : une pointe avancee
            rocher: {
                white: P('M -6 -2 L -6.5 -7 L -2.5 -12.5 L 3 -12 L 6.5 -6.5 L 5.5 -2 Z'),
                dark:  P('M -1.5 -7.5 L 1.5 -9 L 2.6 -6 L -0.4 -5 Z')
            },
            cap: {
                white: P('M -6.5 -11.5 L -1 -11.5 L 6.5 -7.5 L -1 -3.5 L -6.5 -3.5 Z'),
                dark:  P('M 2.2 -7.5 L 4.6 -7.5 L 3.4 -6.6 Z')
            },
            peak: {
                white: P('M -6 -2 L 0 -13 L 6 -2 Z'),
                dark:  P('M -1.6 -7 L 0 -13 L 1.6 -7 L 1.2 -6 L -1.2 -6 Z')
            },
            'patri-tour': {
                white: P('M -4 -3 L 4 -3 L 4 -1.5 L -4 -1.5 Z'
                    + ' M -3 -11 L 3 -11 L 3 -3 L -3 -3 Z'
                    + ' M -4 -12.5 L 4 -12.5 L 4 -10.9 L -4 -10.9 Z'
                    + ' M -3.6 -14 L -2 -14 L -2 -12.5 L -3.6 -12.5 Z'
                    + ' M -0.8 -14 L 0.8 -14 L 0.8 -12.5 L -0.8 -12.5 Z'
                    + ' M 2 -14 L 3.6 -14 L 3.6 -12.5 L 2 -12.5 Z'),
                dark:  P('M -0.6 -7 L 0.6 -7 L 0.6 -5 L -0.6 -5 Z')
            },
            'patri-chapelle': {
                // Nef + toit + clocher (rect plein, jonction nette au toit) +
                // croix posee sur le clocher. Plus de demi-triangles parasites
                // a l'apex: le clocher est plus large que l'apex donc la
                // jonction est propre.
                white: P(
                    // nef
                      'M -5.5 -7 L 5.5 -7 L 5.5 -0.5 L -5.5 -0.5 Z'
                    // toit
                    + ' M -5.5 -7 L 0 -10 L 5.5 -7 Z'
                    // clocher (rect plein, descend dans la nef et depasse au-dessus du toit)
                    + ' M -1.6 -13 L 1.6 -13 L 1.6 -7 L -1.6 -7 Z'
                    // croix verticale, posee sur le clocher
                    + ' M -0.55 -15 L 0.55 -15 L 0.55 -13 L -0.55 -13 Z'
                    // croix horizontale
                    + ' M -2 -14.4 L 2 -14.4 L 2 -13.4 L -2 -13.4 Z'),
                // Ouverture du clocher (abat-son) en couleur fond
                dark: P('M -0.7 -10.5 L 0.7 -10.5 L 0.7 -8.5 L -0.7 -8.5 Z')
            },
            'patri-fort': {
                white: P('M -6 -1 L -6 -8 L -4.5 -8 L -4.5 -10 L -2.5 -10 '
                    + 'L -2.5 -8 L -1 -8 L -1 -12 L 1 -12 L 1 -8 L 2.5 -8 '
                    + 'L 2.5 -10 L 4.5 -10 L 4.5 -8 L 6 -8 L 6 -1 Z'),
                dark:  P('M -0.9 -4 L 0.9 -4 L 0.9 -1 L -0.9 -1 Z')
            },
            'patri-mega': {
                white: P('M -6.5 -2 L 6.5 -2 L 6.5 -0.5 L -6.5 -0.5 Z'
                    + ' M -5 -9 L -2 -9 L -2 -2 L -5 -2 Z'
                    + ' M 2 -9 L 5 -9 L 5 -2 L 2 -2 Z'
                    + ' M -6.5 -9 L 6.5 -11 L 6.5 -9 L -6.5 -7 Z')
            },
            'patri-grotte': {
                white: P('M -7 -1 Q -7 -14 0 -14 Q 7 -14 7 -1 Z'),
                dark:  P('M -3.5 -1 Q -3.5 -10 0 -10 Q 3.5 -10 3.5 -1 Z')
            },
            'patri-antique': {
                white: P('M -6 -11 L 0 -14 L 6 -11 Z'
                    + ' M -6 -11 L 6 -11 L 6 -9.5 L -6 -9.5 Z'
                    + ' M -5 -9.5 L -3.4 -9.5 L -3.4 -1.5 L -5 -1.5 Z'
                    + ' M -0.8 -9.5 L 0.8 -9.5 L 0.8 -1.5 L -0.8 -1.5 Z'
                    + ' M 3.4 -9.5 L 5 -9.5 L 5 -1.5 L 3.4 -1.5 Z'
                    + ' M -6 -1.5 L 6 -1.5 L 6 -0.1 L -6 -0.1 Z')
            },
            'patri-fouille': {
                // Cas special: dessine avec une rotation -30deg dans drawIcon.
                rotated: true,
                white: P('M -1.6 -14 L 1.6 -14 L 1.6 -12.6 L -1.6 -12.6 Z'
                    + ' M -0.7 -12.6 L 0.7 -12.6 L 0.7 -6.6 L -0.7 -6.6 Z'
                    + ' M -3.2 -6.5 L 3.2 -6.5 L 0 -1 Z')
            },
            cible: {
                white: P('M 0 -4 A 4 4 0 1 1 0 -12 A 4 4 0 1 1 0 -4 Z'),
                dark:  P('M 0 -6.3 A 1.7 1.7 0 1 1 0 -9.7 A 1.7 1.7 0 1 1 0 -6.3 Z')
            },
            // Col / breche: sablier (deux triangles joints au centre du bulbe)
            col: {
                white: P('M -6 -14 L 6 -14 L 0 -8 Z M -6 -2 L 6 -2 L 0 -8 Z')
            },
            // Village / hameau: maison simple (toit + porte)
            village: {
                white: P('M -6.5 -1 L -6.5 -7 L 0 -13 L 6.5 -7 L 6.5 -1 Z'),
                dark:  P('M -1.9 -1 L 1.9 -1 L 1.9 -5.4 L -1.9 -5.4 Z')
            },
            // Lac / plan d'eau: goutte
            lac: {
                white: P('M 0 -15 C -3 -11 -6 -8 -6 -5 C -6 -0.5 6 -0.5 6 -5 '
                    + 'C 6 -8 3 -11 0 -15 Z')
            },
            // Riviere / cours d'eau: ruban ondule (le flot)
            river: {
                white: P('M -8 -8 C -6 -11.5 -2 -11.5 0 -8 C 2 -4.5 6 -4.5 8 -8 '
                    + 'L 8 -5.5 C 6 -2 2 -2 0 -5.5 C -2 -9 -6 -9 -8 -5.5 Z')
            }
        };
        // Detection de la sous-categorie patrimoine depuis le nom de l'element.
        // Ordre important: la PREMIERE regle qui matche gagne.
        // Insensible casse + accents (NFD strip).
        function _patriIconKind(nom) {
            if (!nom) return 'patri-fouille';
            var n = String(nom).toLowerCase();
            try { n = n.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch(_e) {}
            if (/\b(stantar|menhir|dolmen|alignement|filitosa|cauria|petra pinzuta)/.test(n)) return 'patri-mega';
            if (/\b(grotte|balma|abri[- ]sous[- ]roche|abri rocheux)/.test(n)) return 'patri-grotte';
            if (/\b(tour|torra|torre|vedetta)\b/.test(n)) return 'patri-tour';
            if (/\b(castel|castello|castellu|castiglio|fort|fortin|citadelle)/.test(n)) return 'patri-fort';
            if (/\b(romain|antique|aleria|mariana|paleo)/.test(n)) return 'patri-antique';
            if (/\b(chiesa|ghjesgia|eglise|chapelle|monastere|couvent|san |santa|sant'|saint|abbaye|ermitage)/.test(n)) return 'patri-chapelle';
            return 'patri-fouille';
        }
        function drawIcon(g, x, y, kind, col, rr, item) {
            // Resolve la cle exacte du picto + couleur du pin
            var pinKind, pictoKey;
            if (kind === 'cible' || kind === 'target') { pinKind = 'cible'; pictoKey = 'cible'; }
            else if (kind === 'patri') { pinKind = 'patri'; pictoKey = _patriIconKind(item && item.name); }
            else if (kind === 'col') { pinKind = 'col'; pictoKey = 'col'; }
            else if (kind === 'village') { pinKind = 'village'; pictoKey = 'village'; }
            else if (kind === 'lac') { pinKind = 'lac'; pictoKey = 'lac'; }
            else if (kind === 'river') { pinKind = 'river'; pictoKey = 'river'; }
            else if (kind === 'vallee') { pinKind = 'vallee'; pictoKey = 'vallee'; }
            else if (kind === 'grotte') { pinKind = 'grotte'; pictoKey = 'grotte'; }
            else if (kind === 'rocher') { pinKind = 'rocher'; pictoKey = 'rocher'; }
            else if (kind === 'cap') { pinKind = 'cap'; pictoKey = 'cap'; }
            else { pinKind = 'peak'; pictoKey = 'peak'; }
            var picto = PICTOS[pictoKey] || PICTOS['patri-fouille'];
            var pinPair = PIN_COLORS[pinKind] || PIN_COLORS.cible;
            // Halo sombre derriere
            g.save();
            g.fillStyle = 'rgba(0,0,0,0.45)';
            g.beginPath(); g.arc(x, y, rr + 5, 0, 2 * Math.PI); g.fill();
            g.fillStyle = 'rgba(0,0,0,0.22)';
            g.beginPath(); g.arc(x, y, rr + 9, 0, 2 * Math.PI); g.fill();
            g.restore();
            // Pin teardrop avec degrade + ombre portee
            g.save();
            g.translate(x, y);
            var s = rr / 10;
            g.scale(s, s);
            // Ombre au sol (ellipse)
            g.fillStyle = 'rgba(0,0,0,0.45)';
            g.fill(PIN_SHADOW);
            // Pin avec degrade
            var grd = g.createLinearGradient(0, -17, 0, 13);
            grd.addColorStop(0, pinPair[0]);
            grd.addColorStop(1, pinPair[1]);
            g.fillStyle = grd;
            g.fill(PIN_PATH);
            g.lineJoin = 'round';
            g.strokeStyle = '#fff';
            g.lineWidth = 1.4 / s;
            g.stroke(PIN_PATH);
            g.strokeStyle = 'rgba(0,0,0,0.45)';
            g.lineWidth = 0.5 / s;
            g.stroke(PIN_PATH);
            // Pictogramme blanc (+ optionnel dark pour les ouvertures)
            if (picto.rotated) {
                g.translate(0, -8);
                g.rotate(-30 * Math.PI / 180);
                g.translate(0, 8);
            }
            g.fillStyle = '#fff';
            if (picto.white) g.fill(picto.white);
            if (picto.dark) {
                g.fillStyle = pinPair[1];
                g.fill(picto.dark);
            }
            g.restore();
        }
        function glyph(g, x, y, kind, col, rr) {
            drawIcon(g, x, y, kind, col, rr);
        }
        function roundRect(g, x, y, w, h, r) {
            g.beginPath();
            g.moveTo(x + r, y);
            g.arcTo(x + w, y, x + w, y + h, r);
            g.arcTo(x + w, y + h, x, y + h, r);
            g.arcTo(x, y + h, x, y, r);
            g.arcTo(x, y, x + w, y, r);
            g.closePath();
        }
        // Pastille label moderne: gradient sombre + pastille kind + nom + sous-texte distance.
        // Si `rects` est passe, on tente plusieurs positions (droite, gauche, droite-haut,
        // gauche-haut, droite-bas, gauche-bas) et on rejette si toutes overlapent un
        // rect deja place. Retourne true si dessine, false si abandonne.
        function labelChip(g, x, y, name, distTxt, kindCol, kind, rects) {
            var fNa = '600 12.5px system-ui, -apple-system, "Segoe UI", sans-serif';
            var fSu = '500 11px system-ui, sans-serif';
            g.font = fNa;
            var nw = g.measureText(name).width;
            g.font = fSu;
            var sw2 = g.measureText('· ' + distTxt).width;
            var pad = 10, hh = 23, gap = 11;
            var totalW = pad + 9 + gap + nw + 5 + sw2 + pad;
            var W = g.canvas.width, H = g.canvas.height;
            // Candidates: droite, gauche, haut-droite, haut-gauche, bas-droite, bas-gauche
            var candidates = [
                { bx: x + 13,            by: y - hh / 2 },
                { bx: x - totalW - 13,   by: y - hh / 2 },
                { bx: x + 13,            by: y - hh - 6 },
                { bx: x - totalW - 13,   by: y - hh - 6 },
                { bx: x + 13,            by: y + 6 },
                { bx: x - totalW - 13,   by: y + 6 }
            ];
            function intersects(a, b) {
                return !(a.bx + a.w < b.bx || b.bx + b.w < a.bx
                       || a.by + a.h < b.by || b.by + b.h < a.by);
            }
            var chosen = null;
            for (var ci = 0; ci < candidates.length; ci++) {
                var c = candidates[ci];
                if (c.bx < 2 || c.bx + totalW > W - 2) continue;
                if (c.by < 38 || c.by + hh > H - 6) continue;
                var rect = { bx: c.bx, by: c.by, w: totalW, h: hh };
                var clash = false;
                if (rects) {
                    for (var ri = 0; ri < rects.length; ri++) {
                        if (intersects(rect, rects[ri])) { clash = true; break; }
                    }
                }
                if (!clash) { chosen = rect; break; }
            }
            if (!chosen) return false;
            if (rects) rects.push(chosen);
            var bx = chosen.bx, by = chosen.by;
            // Fond degrade
            var grd = g.createLinearGradient(bx, by, bx, by + hh);
            grd.addColorStop(0, 'rgba(22,30,42,0.93)');
            grd.addColorStop(1, 'rgba(32,40,52,0.86)');
            g.fillStyle = grd;
            roundRect(g, bx, by, totalW, hh, 12);
            g.fill();
            g.strokeStyle = 'rgba(255,255,255,0.16)';
            g.lineWidth = 1;
            roundRect(g, bx + 0.5, by + 0.5, totalW - 1, hh - 1, 11.5);
            g.stroke();
            // Pastille kind
            g.fillStyle = kindCol;
            g.beginPath();
            g.arc(bx + pad, by + hh / 2, 4.5, 0, 2 * Math.PI);
            g.fill();
            g.strokeStyle = 'rgba(0,0,0,0.45)';
            g.lineWidth = 0.8; g.stroke();
            g.strokeStyle = 'rgba(255,255,255,0.65)';
            g.lineWidth = 0.8;
            g.beginPath();
            g.arc(bx + pad, by + hh / 2, 4.5, 0, 2 * Math.PI);
            g.stroke();
            // Texte
            g.font = fNa;
            g.fillStyle = '#fff';
            g.textAlign = 'left'; g.textBaseline = 'middle';
            g.fillText(name, bx + pad + 9 + gap, by + hh / 2 + 0.5);
            g.font = fSu;
            g.fillStyle = 'rgba(225,235,245,0.78)';
            g.fillText('· ' + distTxt, bx + pad + 9 + gap + nw + 5, by + hh / 2 + 0.5);
            return true;
        }
        // Superposition de la silhouette du relief calcule (skyline MNT)
        // sur le flux camera: permet de comparer visuellement l'horizon
        // synthetique et le vrai pour caler la boussole sans repere connu.
        // Methode PeakLens-like, calage manuel: on ajuste +/-1deg ou
        // Calibrer jusqu'a ce que la silhouette epouse le relief reel.
        var showRelief = false;
        // Reglages de calage du relief, memorises et reutilises: zoom de la
        // silhouette (<1 = dezoome, pour coller a un champ camera plus large)
        // et decalage vertical simple (fraction de la hauteur, monte/descend
        // toute la silhouette d'un bloc pour aligner l'horizon).
        var reliefZoom = 1, reliefVOff = 0;
        try {
            var _rz = parseFloat(localStorage.getItem('pwaVScamReliefZoom'));
            if (isFinite(_rz) && _rz >= 0.4 && _rz <= 1.8) reliefZoom = _rz;
            // le champ est desormais calcule (majChamp) : un zoom regle pour compenser l'ancien
            // champ fixe de 63 deg fausserait le nouveau -> remis a 1 une seule fois
            if (localStorage.getItem('pwaVScamChampV2') !== '1') {
                reliefZoom = 1;
                localStorage.removeItem('pwaVScamReliefZoom');
                localStorage.setItem('pwaVScamChampV2', '1');
            }
            var _rv = parseFloat(localStorage.getItem('pwaVScamReliefVOff'));
            if (isFinite(_rv)) reliefVOff = Math.max(-0.35, Math.min(0.35, _rv));
        } catch(_e) {}
        // Mode "calage par perspective figee" : silhouette dessinee comme
        // si heading == calibAz (donc immobile a l'ecran quand l'utilisateur
        // pivote). Il oriente physiquement le tel pour superposer, et tape
        // "Caler ici" -> headingOffset = calibAz - rawHeading.
        var calibAz = (typeof opts.calibAz === 'number') ? opts.calibAz: null;
        if (calibAz != null) showRelief = true;
        function drawRelief(g, W, H, f, cx, cyH) {
            if (!showRelief || !res.rayProf || !res.rayProf.length) return;
            // En mode calage, on figue la silhouette au centre de l'ecran
            // (anchoree sur calibAz), sinon elle suit le cap (heading).
            var anchor = (calibAz != null) ? calibAz: heading;
            var refPitch = (calibAz != null) ? 0 : pitch;
            var rp = res.rayProf;
            var hasBands = !!(rp[0] && rp[0].bandMax && res.bandOut);
            // f et cyH integrent deja le calage (zoom + decalage vertical).
            // La plage angulaire collectee s'elargit quand on dezoome
            // (reliefZoom < 1) pour que la silhouette remplisse l'ecran.
            var inFov = [];
            for (var r = 0; r < rp.length; r++) {
                var a = ((rp[r].bearing - anchor + 540) % 360) - 180;
                if (Math.abs(a) > hfov / 2 / reliefZoom + 2) continue;
                var x = cx + f * Math.tan(a * Math.PI / 180);
                inFov.push({ x: x, a: a, ray: rp[r] });
            }
            if (inFov.length < 2) return;
            inFov.sort(function(p, q) { return p.a - q.a; });
            function yFromAng(ang) {
                if (ang == null || ang <= -89) return H + 4;
                var y = cyH - f * Math.tan((ang - refPitch) * Math.PI / 180);
                return Math.max(-1500, Math.min(H + 8, y));
            }
            if (hasBands) {
                // SILHOUETTES PAR BANDE: peindre du loin au proche pour que
                // les reliefs proches OCCLUDENT les plus eloignes. Palette
                // topographique : proche = vert-olive profond, mid = gris-vert
                // brumeux, loin = bleu-gris atmospherique (perspective aerienne).
                var NB = res.bandOut.length;
                // Interpolation lineaire entre 3 couleurs cle:
                // t=0   -> RGB(58, 92, 64)   olive forestier
                // t=0.5 -> RGB(120,135,128)  gris-vert
                // t=1   -> RGB(180,200,215)  bleu-gris brume
                var bandFill = function(t, al) {
                    var r, gn, b;
                    if (t < 0.5) {
                        var u = t * 2;
                        r = 58 + u * (120 - 58);
                        gn = 92 + u * (135 - 92);
                        b = 64 + u * (128 - 64);
                    } else {
                        var u2 = (t - 0.5) * 2;
                        r = 120 + u2 * (180 - 120);
                        gn = 135 + u2 * (200 - 135);
                        b = 128 + u2 * (215 - 128);
                    }
                    return 'rgba(' + Math.round(r) + ',' + Math.round(gn) + ','
                        + Math.round(b) + ',' + al + ')';
                };
                var bandLine = function(t) {
                    // Filet plus sombre que le fill (0.55x) pour relief contraste
                    var r, gn, b;
                    if (t < 0.5) {
                        var u = t * 2;
                        r = (58 + u * (120 - 58)) * 0.55;
                        gn = (92 + u * (135 - 92)) * 0.55;
                        b = (64 + u * (128 - 64)) * 0.55;
                    } else {
                        var u2 = (t - 0.5) * 2;
                        r = (120 + u2 * (180 - 120)) * 0.7;
                        gn = (135 + u2 * (200 - 135)) * 0.7;
                        b = (128 + u2 * (215 - 128)) * 0.7;
                    }
                    return 'rgba(' + Math.round(r) + ',' + Math.round(gn) + ','
                        + Math.round(b) + ',' + (0.88 - t * 0.15) + ')';
                };
                for (var bnd = NB - 1; bnd >= 0; bnd--) {
                    var t = (NB > 1) ? bnd / (NB - 1) : 0;     // 0=proche 1=loin
                    // Plus opaque en premier plan, fond atmospherique au loin
                    var al = 0.62 - t * 0.25;
                    g.fillStyle = bandFill(t, al);
                    g.beginPath();
                    g.moveTo(inFov[0].x, H + 4);
                    for (var i = 0; i < inFov.length; i++) {
                        var aa = inFov[i].ray.bandMax
                            ? inFov[i].ray.bandMax[bnd] : -90;
                        g.lineTo(inFov[i].x, yFromAng(aa));
                    }
                    g.lineTo(inFov[inFov.length - 1].x, H + 4);
                    g.closePath(); g.fill();
                    // Trace de l'arete (plus epais en premier plan)
                    g.strokeStyle = bandLine(t);
                    g.lineWidth = (bnd === 0) ? 2.4 : (bnd === 1 ? 1.8 : 1.3);
                    g.lineJoin = 'round';
                    g.beginPath();
                    var started = false;
                    for (var k = 0; k < inFov.length; k++) {
                        var av = inFov[k].ray.bandMax
                            ? inFov[k].ray.bandMax[bnd] : -90;
                        if (av != null && av > -89) {
                            var py = yFromAng(av);
                            if (!started) { g.moveTo(inFov[k].x, py); started = true; }
                            else g.lineTo(inFov[k].x, py);
                        } else { started = false; }
                    }
                    g.stroke();
                }
            } else {
                // Repli: silhouette unique du skyline (anciens res sans bandMax)
                g.fillStyle = 'rgba(255,100,180,0.18)';
                g.beginPath();
                g.moveTo(inFov[0].x, H + 4);
                for (var ii = 0; ii < inFov.length; ii++) {
                    g.lineTo(inFov[ii].x,
                        yFromAng(inFov[ii].ray.sky ? inFov[ii].ray.sky.ang: -90));
                }
                g.lineTo(inFov[inFov.length - 1].x, H + 4);
                g.closePath(); g.fill();
                g.strokeStyle = 'rgba(255,100,180,0.9)';
                g.lineWidth = 2;
                g.beginPath();
                for (var jj = 0; jj < inFov.length; jj++) {
                    var ay = yFromAng(inFov[jj].ray.sky ? inFov[jj].ray.sky.ang: -90);
                    if (jj === 0) g.moveTo(inFov[jj].x, ay);
                    else g.lineTo(inFov[jj].x, ay);
                }
                g.stroke();
            }
        }
        function draw() {
            raf = 0;
            if (dead) return;
            var W = canvas.width, H = canvas.height, g = canvas.getContext('2d');
            g.clearRect(0, 0, W, H);
            majChamp();
            // f, cyW et halfFov integrent le calage du relief (zoom + decalage
            // vertical) : la silhouette ET les marqueurs / horizon / reperes
            // cardinaux le suivent. cyH reste le vrai centre ecran (reticule).
            // reliefZoom=1 + reliefVOff=0 -> projection identique au defaut.
            var f = ((W / 2) / Math.tan((hfov / 2) * Math.PI / 180)) * reliefZoom;
            var cx = W / 2, cyH = H / 2;
            var cyW = cyH + reliefVOff * H;
            var halfFov = (hfov / 2) / reliefZoom;
            // roulis : rotation autour du centre de l'ecran (sens horaire positif, comme le canvas)
            var rRad = roulis * Math.PI / 180, rCos = Math.cos(rRad), rSin = Math.sin(rRad);
            function tourne(px, py) {
                var dx = px - cx, dy = py - cyH;
                return [cx + dx * rCos - dy * rSin, cyH + dx * rSin + dy * rCos];
            }
            g.save();
            g.translate(cx, cyH); g.rotate(rRad); g.translate(-cx, -cyH);
            // Silhouette MNT en premier (sous les marqueurs et l'horizon)
            drawRelief(g, W, H, f, cx, cyW);
            // horizon + reticule + cap
            var hy = cyW + f * Math.tan(pitch * Math.PI / 180);
            g.strokeStyle = 'rgba(255,255,255,0.45)'; g.lineWidth = 1;
            g.beginPath(); g.moveTo(-W, hy); g.lineTo(2 * W, hy); g.stroke();
            g.restore();
            g.strokeStyle = 'rgba(255,255,255,0.6)';
            g.beginPath(); g.moveTo(cx, cyH - 14); g.lineTo(cx, cyH + 14);
            g.moveTo(cx - 14, cyH); g.lineTo(cx + 14, cyH); g.stroke();
            // marqueurs reperes cardinaux
            g.font = 'bold 13px Segoe UI'; g.textAlign = 'center';
            for (var cdir = 0; cdir < 360; cdir += 45) {
                var ca = ((cdir - heading + 540) % 360) - 180;
                if (Math.abs(ca) <= halfFov) {
                    var cxp = cx + f * Math.tan(ca * Math.PI / 180);
                    g.fillStyle = 'rgba(255,255,255,0.75)';
                    g.fillText(card(cdir), cxp, 60);
                    g.strokeStyle = 'rgba(255,255,255,0.25)';
                    g.beginPath(); g.moveTo(cxp, 64); g.lineTo(cxp, H); g.stroke();
                }
            }
            g.textAlign = 'left';
            // ----- Phase 1 : projeter chaque item en pixel + scorer -----
            // Score = priorite d'affichage. On veut afficher en priorite:
            // (a) les elements PROCHES (parallaxe -> ils sont les plus discriminants)
            // (b) les elements proches du CENTRE de l'ecran (axe du regard)
            // (c) les sommets et patrimoine plutot que les cibles perso
            // (a moins que la cible soit tres proche).
            var visible = [];
            items.forEach(function(it) {
                var a = ((it.bearing - heading + 540) % 360) - 180;
                if (Math.abs(a) > halfFov) return;
                var x = cx + f * Math.tan(a * Math.PI / 180);
                var y = cyW - f * Math.tan((it.ang - pitch) * Math.PI / 180);
                var xyR = tourne(x, y); x = xyR[0]; y = xyR[1];   // le repere suit le roulis
                y = Math.max(8, Math.min(H - 12, y));
                var col = _vsPtCol(it.kind, it.dist, R);
                var rr = Math.max(7, 11 - 4 * Math.min(1, it.dist / R));
                var distScore = 1 - Math.min(1, it.dist / R);            // 1 proche, 0 loin
                var centerScore = 1 - Math.abs(a) / halfFov;             // 1 centre, 0 bord
                var kindScore = (it.kind === 'cible') ? 0.95
                              : (it.kind === 'patri') ? 1.0
                              : 0.85;
                var score = distScore * 0.55 + centerScore * 0.35 + kindScore * 0.10;
                visible.push({ it: it, x: x, y: y, rr: rr, col: col, score: score, a: a });
            });
            // ----- Phase 2 : clustering icones (icones trop proches en pixels) -----
            // 2 icones a moins de (rr1 + rr2) px de distance euclid -> on garde
            // la plus prioritaire, on agrege l'autre dans son cluster.
            visible.sort(function(p, q) { return q.score - p.score; });
            var kept = [];
            visible.forEach(function(p) {
                for (var i = 0; i < kept.length; i++) {
                    var k = kept[i];
                    var dx = k.x - p.x, dy = k.y - p.y;
                    var minD = k.rr + p.rr + 2;
                    if (dx * dx + dy * dy < minD * minD) {
                        k.cluster = (k.cluster || 0) + 1;
                        k.clusterItems = k.clusterItems || [];
                        k.clusterItems.push(p.it);
                        return;
                    }
                }
                kept.push(p);
            });
            // ----- Phase 3 : determiner combien d'icones / labels afficher -----
            // Beaucoup de points -> on tronque pour preserver la lisibilite.
            // Le seuil depend du FOV / taille ecran.
            var MAX_LABELS = Math.max(8, Math.min(18, Math.round(W / 60)));
            var rects = [];
            // ----- Phase 4 : rendu (du loin au pres pour z-order correct) -----
            kept.slice().sort(function(p, q) {
                return q.it.dist - p.it.dist;
            }).forEach(function(p) {
                var it = p.it, x = p.x, y = p.y, rr = p.rr, col = p.col;
                // Tige d'ancrage vers la skyline (ou ligne d'horizon)
                var stemY = cyW + f * Math.tan(-pitch * Math.PI / 180);
                if (res.rayProf && res.rayProf.length) {
                    var nearest = null, bd = 999;
                    for (var ri = 0; ri < res.rayProf.length; ri++) {
                        var diff = Math.abs(((res.rayProf[ri].bearing - it.bearing + 540) % 360) - 180);
                        if (diff < bd) { bd = diff; nearest = res.rayProf[ri]; }
                    }
                    if (nearest && nearest.sky && nearest.sky.ang > it.ang - 2) {
                        stemY = cyW - f * Math.tan((nearest.sky.ang - pitch) * Math.PI / 180);
                    }
                }
                if (stemY > y + 3) {
                    var farT = Math.min(1, it.dist / R);
                    g.strokeStyle = 'rgba(255,255,255,' + (0.85 - 0.4 * farT) + ')';
                    g.lineWidth = farT > 0.6 ? 1.4 : 2;
                    if (farT > 0.6) g.setLineDash([4, 3]); else g.setLineDash([]);
                    g.beginPath();
                    g.moveTo(x, y + rr * 0.7);
                    g.lineTo(x, Math.min(H - 4, stemY));
                    g.stroke();
                    g.setLineDash([]);
                }
                drawIcon(g, x, y, it.kind, col, rr, it);
                // Badge cluster "+N" si plusieurs items agreges
                if (p.cluster) {
                    var bn = '+' + p.cluster;
                    g.save();
                    g.fillStyle = '#fff';
                    g.strokeStyle = 'rgba(0,0,0,0.6)';
                    g.lineWidth = 1.2;
                    g.beginPath();
                    g.arc(x + rr * 0.7, y - rr * 0.7, 8, 0, 2 * Math.PI);
                    g.fill(); g.stroke();
                    g.fillStyle = '#1a2435';
                    g.font = '700 10px system-ui, sans-serif';
                    g.textAlign = 'center'; g.textBaseline = 'middle';
                    g.fillText(bn, x + rr * 0.7, y - rr * 0.7);
                    g.textAlign = 'left'; g.textBaseline = 'alphabetic';
                    g.restore();
                }
            });
            // Labels: ordre de priorite (le plus pertinent gagne la place)
            var labeled = 0;
            kept.forEach(function(p) {
                if (labeled >= MAX_LABELS) return;
                if (labelChip(g, p.x, p.y, p.it.name, dTxt(p.it.dist),
                              p.col, p.it.kind, rects)) {
                    labeled++;
                }
            });
            drawMiniMap();
        }
        // -------- Mini-carte Leaflet + overlay --------
        // Le fond Leaflet (tuiles OSM/OpenTopo, perimetre du viewshed et
        // points visibles) est dessine UNE FOIS a l'init. L'overlay canvas
        // ne porte que le secteur FOV + le marqueur Nord (mis a jour a chaque
        // frame). Le tout est nord-en-haut (carte non rotative).
        var miniLMap = null, miniLayers = null, miniItemMarkers = [], obsMarker = null;
        // (Re)place les marqueurs des items sur la mini-carte. Appele a
        // l'init puis a chaque rafraichissement (res._setCamItems), d'ou la
        // suppression prealable des marqueurs precedents.
        function placeMiniItems() {
            if (!miniLayers) return;
            miniItemMarkers.forEach(function(mk) {
                try { miniLayers.removeLayer(mk); } catch(_e) {}
            });
            miniItemMarkers.length = 0;
            items.forEach(function(it) {
                if (it.lat == null || it.lon == null) return;
                var col = (it.kind === 'patri') ? '#ff66b3'
                    : (it.kind === 'peak') ? '#ffd24a'
                    : (it.kind === 'col') ? '#b9a6e0'
                    : (it.kind === 'village') ? '#e8685a'
                    : (it.kind === 'lac') ? '#5ac8ee'
                    : (it.kind === 'river') ? '#5fd6cc'
                    : (it.kind === 'vallee') ? '#9cc486'
                    : (it.kind === 'grotte') ? '#b4b4c0'
                    : (it.kind === 'rocher') ? '#c9b8a6'
                    : (it.kind === 'cap') ? '#8fb6d2' : '#88c0d0';
                var mk = L.circleMarker([it.lat, it.lon], {
                    radius: 3.5, color: '#000', fillColor: col,
                    fillOpacity: 1, weight: 1, interactive: false
                }).addTo(miniLayers);
                miniItemMarkers.push(mk);
            });
            if (obsMarker) { try { obsMarker.bringToFront(); } catch(_e) {} }
        }
        function initMiniMap() {
            if (typeof L === 'undefined' || !L.map) return;
            try {
                miniLMap = L.map(miniLeafDiv, {
                    zoomControl: false, attributionControl: false,
                    // Rendu canvas des vecteurs (cercles, visPts, marqueurs)
                    // au lieu du SVG par defaut : indispensable pour pouvoir
                    // rasteriser le champ de visibilite 2D dans la photo
                    // (takePhoto compose ce <canvas>, pas du SVG).
                    preferCanvas: true,
                    // Pas de drag (l'observateur doit rester au centre pour
                    // que le secteur FOV soit aligne sur sa position) mais
                    // les zooms sont autorises -- en mode 'center' (pinch
                    // et molette zooment autour du centre, donc l'observateur
                    // ne sort jamais du milieu).
                    dragging: false,
                    scrollWheelZoom: 'center',
                    touchZoom: 'center',
                    doubleClickZoom: 'center',
                    boxZoom: false, keyboard: false,
                    fadeAnimation: false, zoomAnimation: true,
                    inertia: false, minZoom: 5, maxZoom: 19
                });
                miniLeafDiv.style.cursor = 'crosshair';
                // Zoom initial: centre sur l'utilisateur de maniere prononcee
                // (on prend la moitie du rayon comme reference -> l'observateur
                // est dominant et son environnement proche est lisible).
                // L'utilisateur peut dezoomer pour voir la portee complete.
                var radM = res.radiusM || 1000;
                var lat = res.lat;
                var mPerPx = (radM * 0.45) / 70;
                var zCalc = Math.log2(156543.03 * Math.cos(lat * Math.PI / 180) / mPerPx);
                var z = Math.max(8, Math.min(18, Math.round(zCalc)));
                miniLMap.setView([res.lat, res.lon], z);
                L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
                    maxZoom: 19, crossOrigin: true
                }).addTo(miniLMap);
                miniLayers = L.layerGroup().addTo(miniLMap);
                // Perimetre du viewshed (cercle radius radiusM)
                L.circle([res.lat, res.lon], {
                    radius: radM, color: '#4eafff', weight: 1.5,
                    fillColor: '#4eafff', fillOpacity: 0.04, dashArray: '4,3'
                }).addTo(miniLayers);
                // Echantillon de points visibles (limites a ~400 pour la perf)
                if (res.visPts && res.visPts.length) {
                    var step = Math.max(1, Math.ceil(res.visPts.length / 400));
                    for (var i = 0; i < res.visPts.length; i += step) {
                        var vp = res.visPts[i];
                        L.circleMarker([vp.lat, vp.lon], {
                            radius: 1.2, color: '#7cbf6b', fillColor: '#7cbf6b',
                            fillOpacity: 0.7, weight: 0,
                            interactive: false
                        }).addTo(miniLayers);
                    }
                }
                // Observateur d'abord, puis items par-dessus (placeMiniItems
                // remet l'observateur au premier plan apres chaque ajout).
                obsMarker = L.circleMarker([res.lat, res.lon], {
                    radius: 5.5, color: '#fff', fillColor: '#4eafff',
                    fillOpacity: 1, weight: 2.2, interactive: false
                }).addTo(miniLayers);
                // Items visibles (sommets / patrimoine / cibles) : places via
                // placeMiniItems pour pouvoir etre rafraichis quand
                // l'enrichissement asynchrone (OSM) arrive.
                placeMiniItems();
                // Force un repaint apres apparition (sinon tuiles grises)
                setTimeout(function() {
                    try { miniLMap.invalidateSize(); } catch(_e) {}
                }, 120);
                // Tap-to-calibrate: l'utilisateur tape un point qu'il voit
                // dans la camera -> on cale le cap dessus en deduisant
                // l'offset capteur (le seul vrai inconnu: on a deja la
                // direction objective (lat/lon -> bearing) et la direction
                // capteur (rawHeading)).
                // Boutons +/- : zoom autour du centre (pas de pan)
                zInBtn.onclick = function(ev) {
                    ev.stopPropagation(); miniLMap.zoomIn();
                };
                zOutBtn.onclick = function(ev) {
                    ev.stopPropagation(); miniLMap.zoomOut();
                };
                // Garantit que l'observateur reste au centre apres tout zoom
                // (Leaflet peut decentrer subtilement apres invalidateSize).
                miniLMap.on('zoomend', function() {
                    miniLMap.setView([res.lat, res.lon], miniLMap.getZoom(),
                        { animate: false });
                });
                miniLMap.on('click', function(e) {
                    if (calibAz != null) {
                        // Mode calage: tape la mini-carte pour deplacer la
                        // silhouette sur cette direction (autre point de vue).
                        var cb = _vsBearing(res.lat, res.lon,
                            e.latlng.lat, e.latlng.lng);
                        setCalibAz(cb);
                        showToast('Silhouette deplacee: azimut '
                            + Math.round(cb) + '°', 2500);
                        return;
                    }
                    if (!haveHeading) {
                        showToast('Pas de cap detecte. Autoriser la boussole.', 4000);
                        return;
                    }
                    var ll = e.latlng;
                    var bear = _vsBearing(res.lat, res.lon, ll.lat, ll.lng);
                    var distM = _vsDist(res.lat, res.lon, ll.lat, ll.lng);
                    headingOffset = ((bear - rawHeading + 540) % 360) - 180;
                    saveOff(); applyOffset();
                    smX = null; smY = null; lastShownCap = null; tick();
                    showToast('Cap cale: ' + Math.round(bear) + '°'
                        + ' · ' + (distM > 1000
                            ? (distM / 1000).toFixed(1) + ' km'
                            : Math.round(distM) + ' m'), 3500);
                    // Pulse de confirmation a l'endroit tape
                    var puls = L.circleMarker(ll, {
                        radius: 5, color: '#ff8c00', fillColor: '#ffae3a',
                        fillOpacity: 0.95, weight: 2.5, interactive: false
                    }).addTo(miniLayers);
                    setTimeout(function() {
                        try { puls.setStyle({ radius: 16, weight: 1, fillOpacity: 0.15 }); } catch(_e){}
                    }, 60);
                    setTimeout(function() {
                        try { miniLayers.removeLayer(puls); } catch(_e){}
                    }, 1400);
                });
            } catch(_e) {}
        }
        // Overlay canvas: FOV + Nord + (en mode calage) trait perspective
        function drawMiniMap() {
            var ctx = miniOverlay.getContext('2d');
            var W = miniOverlay.width, H = miniOverlay.height;
            ctx.clearRect(0, 0, W, H);
            var mcx = W / 2, mcy = H / 2;
            // Centre de la carte = position observateur (toujours centre du div).
            // On represente la portee comme un cercle "rayon FOV" pour le
            // secteur jaune (rayon = ~70% du demi-cote = la limite viewshed).
            var R = Math.min(mcx, mcy) - 12;
            // Cible perspective (mode calage) : segment pointille violet
            if (calibAz != null) {
                var ta = calibAz * Math.PI / 180;
                ctx.strokeStyle = 'rgba(168,58,138,0.95)';
                ctx.setLineDash([8, 5]);
                ctx.lineWidth = 3;
                ctx.beginPath();
                ctx.moveTo(mcx, mcy);
                ctx.lineTo(mcx + (R - 6) * Math.sin(ta),
                           mcy - (R - 6) * Math.cos(ta));
                ctx.stroke();
                ctx.setLineDash([]);
            }
            // Secteur de champ de vision
            if (haveHeading) {
                var hd = heading * Math.PI / 180;
                var halfFov = (hfov / 2) * Math.PI / 180;
                ctx.fillStyle = 'rgba(255,200,80,0.32)';
                ctx.strokeStyle = 'rgba(255,200,80,0.95)';
                ctx.lineWidth = 2.5;
                ctx.beginPath();
                ctx.moveTo(mcx, mcy);
                ctx.arc(mcx, mcy, R - 4,
                        hd - halfFov - Math.PI / 2,
                        hd + halfFov - Math.PI / 2);
                ctx.closePath();
                ctx.fill(); ctx.stroke();
                // Axe central du regard
                ctx.strokeStyle = 'rgba(255,240,120,1)';
                ctx.lineWidth = 3;
                ctx.beginPath();
                ctx.moveTo(mcx, mcy);
                ctx.lineTo(mcx + (R - 4) * Math.sin(hd),
                           mcy - (R - 4) * Math.cos(hd));
                ctx.stroke();
            }
            // Marqueur Nord (triangle rouge en haut + N)
            ctx.fillStyle = '#ff3a3a';
            ctx.beginPath();
            ctx.moveTo(mcx, 6);
            ctx.lineTo(mcx - 11, 28);
            ctx.lineTo(mcx + 11, 28);
            ctx.closePath(); ctx.fill();
            ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.8; ctx.stroke();
            ctx.fillStyle = '#fff';
            ctx.font = 'bold 18px Segoe UI';
            ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.fillText('N', mcx, 46);
            // Echelle en bas
            ctx.font = '700 13px Segoe UI';
            var radM2 = res.radiusM || 1;
            var rkm = radM2 >= 1000
                ? (radM2 / 1000).toFixed(radM2 >= 10000 ? 0 : 1) + ' km'
                : Math.round(radM2) + ' m';
            ctx.fillStyle = 'rgba(0,0,0,0.65)';
            ctx.fillRect(mcx - 38, H - 22, 76, 16);
            ctx.fillStyle = '#fff';
            ctx.fillText('R = ' + rkm, mcx, H - 14);
        }
        function schedule() { if (!raf && !dead) raf = requestAnimationFrame(draw); }
        // Carte de detail d'un repere, ouverte en tapant une ligne de la liste.
        function showItemDetail(it) {
            if (!it) return;
            var ex = ov.querySelector('#pwaCamItemDetail');
            if (ex) ex.remove();
            var KL = { peak: 'Sommet', col: 'Col / brèche', village: 'Village',
                lac: 'Lac', patri: 'Patrimoine', cible: 'Point personnel' };
            var kc = _vsPtCol(it.kind, it.dist, R);
            var crd = ['N','NE','E','SE','S','SO','O','NO']
                [Math.round((((it.bearing % 360) + 360) % 360) / 45) % 8];
            var d = document.createElement('div');
            d.id = 'pwaCamItemDetail';
            d.style.cssText = 'position:absolute;left:50%;top:50%;'
                + 'transform:translate(-50%,-50%);z-index:16;'
                + 'background:rgba(20,26,34,0.97);color:#fff;border-radius:12px;'
                + 'padding:14px 16px;font:13px Segoe UI;min-width:248px;max-width:86vw;'
                + 'box-shadow:0 6px 26px rgba(0,0,0,0.6);';
            function row(l, v) {
                return '<div style="display:flex;justify-content:space-between;'
                    + 'gap:16px;padding:3px 0;"><span style="opacity:0.62;">' + l
                    + '</span><span style="font-weight:600;text-align:right;">' + v
                    + '</span></div>';
            }
            var h = '<div style="display:flex;align-items:center;gap:8px;'
                + 'margin-bottom:8px;"><span style="color:' + kc
                + ';font-size:17px;line-height:1;">●</span>'
                + '<span style="flex:1;font-weight:700;font-size:15px;">'
                + escapeHtml(it.name) + '</span>'
                + '<button id="pwaCamItemX" style="background:none;border:none;'
                + 'color:#fff;font-size:21px;cursor:pointer;line-height:1;'
                + 'padding:0 2px;">×</button></div>';
            h += row('Type', KL[it.kind] || it.kind);
            h += row('Distance', dTxt(it.dist));
            h += row('Direction', Math.round(((it.bearing % 360) + 360) % 360)
                + '° (' + crd + ')');
            if (it.elev != null) h += row('Altitude', it.elev + ' m');
            if (it.ang != null) h += row('Hauteur vue',
                (it.ang > 0 ? '+' : '') + it.ang.toFixed(1) + '°');
            if (it.lat != null && it.lon != null) h += row('Coordonnées',
                it.lat.toFixed(5) + ', ' + it.lon.toFixed(5));
            h += '<button id="pwaCamItemAim" style="width:100%;margin-top:11px;'
                + 'background:#fff;color:#1a2530;border:none;border-radius:7px;'
                + 'padding:9px;cursor:pointer;font:700 12px var(--sans,Segoe UI,sans-serif);">'
                + 'Caler le cap sur ce repère</button>';
            d.innerHTML = h;
            ov.appendChild(d);
            d.querySelector('#pwaCamItemX').onclick = function() { d.remove(); };
            d.querySelector('#pwaCamItemAim').onclick = function() {
                if (!haveHeading) { showToast('Pas de cap detecte.', 3000); return; }
                headingOffset = ((it.bearing - rawHeading + 540) % 360) - 180;
                saveOff(); applyOffset();
                smX = null; smY = null; lastShownCap = null; tick();
                showToast('Cap calé sur ' + it.name, 3000);
                d.remove();
            };
        }
        function refreshList() {
            var inFov = items.filter(function(it) {
                var a = Math.abs(((it.bearing - heading + 540) % 360) - 180);
                return a <= Math.max(hfov / 2, 35);
            }).map(function(it) {
                it._off = ((it.bearing - heading + 540) % 360) - 180; return it;
            }).sort(function(a, b) {
                return Math.abs(a._off) - Math.abs(b._off) || a.dist - b.dist;
            });
            var gl = { peak: '▲', patri: '◆', cible: '●',
                       col: '∨', village: '⌂', lac: '≈', river: '~' };
            list.innerHTML = '<div style="font-weight:600;margin-bottom:6px;">Dans la '
                + 'direction (cap ' + Math.round(heading) + '° ' + card(heading) + ') — '
                + inFov.length + ' element(s)'
                + (inFov.length ? ' · touche une ligne pour le détail' : '') + '</div>'
                + (inFov.length ? inFov.map(function(it, idx) {
                    var off = Math.round(it._off);
                    var ar = off < -1 ? ('‹ ' + (-off) + '°')
                        : off > 1 ? (off + '° ›') : '◉ face';
                    return '<div data-li="' + idx + '" style="display:flex;gap:8px;'
                        + 'align-items:center;padding:6px 0;cursor:pointer;'
                        + 'border-bottom:1px solid rgba(255,255,255,0.12);">'
                        + '<span style="width:54px;color:#cfd8dc;">' + ar + '</span>'
                        + '<span style="width:14px;color:' + _vsPtCol(it.kind, it.dist, R) + ';">'
                        + (gl[it.kind] || '●') + '</span>'
                        + '<span style="flex:1;">' + escapeHtml(it.name) + '</span>'
                        + '<span style="color:#b0bec5;">' + dTxt(it.dist) + ' ›</span></div>';
                }).join('') : '<div style="opacity:0.7;">Rien de visible dans cette direction.</div>');
            list.querySelectorAll('[data-li]').forEach(function(rw) {
                rw.onclick = function() {
                    showItemDetail(inFov[parseInt(rw.dataset.li, 10)]);
                };
            });
        }
        var listOpen = false;
        function tick() { schedule(); if (listOpen) refreshList(); }
        var capEl = hud.querySelector('#pwaCamCap');
        var lastCapUpd = 0;
        function setHeading(h) {
            // Lisse l'echantillon brut AVANT toute lecture, sinon les
            // micro-vibrations du magnetometre se voient dans les boutons
            // cardinaux et la barre HUD.
            rawHeading = smoothHeading(((h % 360) + 360) % 360);
            applyOffset();
            var now = Date.now();
            if (now - lastCapUpd > 150) {
                var disp = Math.round(heading);
                if (lastShownCap == null
                    || Math.abs(((disp - lastShownCap + 540) % 360) - 180) >= 2) {
                    capEl.textContent = 'Cap ' + disp + '° ' + card(heading);
                    lastShownCap = disp;
                }
                lastCapUpd = now;
            }
            tick();
        }
        saveOff();
        // Sources de cap acceptees, dans l'ordre:
        //   1) webkitCompassHeading (iOS Safari) -- toujours absolu / boussole
        //   2) deviceorientationabsolute avec absolute=true (Android Chrome)
        //      -> on calcule le cap a partir de l'attitude complete a,b,g
        //         (pas seulement alpha) sinon ca ne marche qu'en portrait
        //         vertical. Voir derivation ci-dessous.
        // ON IGNORE les evenements 'deviceorientation' relatifs (absolute=false
        // sans webkitCompassHeading) : leur alpha derive sans calage au Nord.
        function onOri(ev) {
            var hd = null;
            var pComputed = null;
            if (typeof ev.webkitCompassHeading === 'number'
                && isFinite(ev.webkitCompassHeading)) {
                // iOS Safari: webkitCompassHeading est deja le cap "boussole"
                // du haut physique du device. On compense l'orientation ecran.
                hd = ev.webkitCompassHeading;
                var so = 0;
                try { so = (screen.orientation && screen.orientation.angle)
                    || window.orientation || 0; } catch(_e) {}
                hd = ((hd + so) % 360 + 360) % 360;
                if (typeof ev.beta === 'number' && isFinite(ev.beta)) {
                    pComputed = ev.beta - 90;
                    // iPhone (2026-12-06) : avec beta ET gamma, l'inclinaison et le roulis se calculent
                    // comme sur Android, sans dependre du cap : l'inclinaison reste juste telephone
                    // penche ou en paysage, et le relief suit le roulis (en portrait).
                    if (typeof ev.gamma === 'number' && isFinite(ev.gamma)) {
                        var ib = ev.beta * Math.PI / 180, ig = ev.gamma * Math.PI / 180;
                        var icz = -Math.cos(ib) * Math.cos(ig);
                        pComputed = Math.atan2(icz, Math.sqrt(Math.max(0, 1 - icz * icz))) * 180 / Math.PI;
                        var irB = 0;
                        if (so === 0 && Math.sin(ib) > 0.5) {
                            irB = Math.atan2(-Math.cos(ib) * Math.sin(ig), Math.sin(ib)) * 180 / Math.PI;
                            if (Math.abs(irB) > 25) irB = 0;
                        }
                        roulis = roulis * 0.85 + irB * 0.15;
                    }
                }
            } else if (ev.absolute === true
                && typeof ev.alpha === 'number' && isFinite(ev.alpha)
                && typeof ev.beta === 'number' && isFinite(ev.beta)
                && typeof ev.gamma === 'number' && isFinite(ev.gamma)) {
                // Android Chrome (et autres conformes W3C).
                // Decomposition Z-X'-Y'' (alpha,beta,gamma) -> matrice R.
                // Direction camera dans world frame = -R * [0,0,1]^T
                // Au lieu d'utiliser (360 - alpha) (qui ne marche QUE phone
                // vertical car gimbal lock a beta=90), on projette le vecteur
                // camera sur le plan horizontal pour avoir le cap exact.
                var rad = Math.PI / 180;
                var a = ev.alpha * rad, b = ev.beta * rad, g = ev.gamma * rad;
                var ca = Math.cos(a), sa = Math.sin(a);
                var cb = Math.cos(b), sb = Math.sin(b);
                var cg = Math.cos(g), sg = Math.sin(g);
                var cx = -ca * sg - sa * sb * cg;     // est du camera-forward
                var cy =  ca * sb * cg - sa * sg;     // nord du camera-forward
                var cz = -cb * cg;                    // composante verticale
                var horiz = Math.sqrt(cx * cx + cy * cy);
                if (horiz > 0.001) {
                    hd = (Math.atan2(cx, cy) * 180 / Math.PI + 360) % 360;
                    pComputed = Math.atan2(cz, horiz) * 180 / Math.PI;
                }
                // verticale du monde vue dans le repere de l'ecran : (-cos b sin g, sin b)
                var rBrut = 0, soR = 0;
                try { soR = (screen.orientation && screen.orientation.angle) || window.orientation || 0; } catch(_e) {}
                if (soR === 0 && sb > 0.5) {
                    rBrut = Math.atan2(-cb * sg, sb) * 180 / Math.PI;
                    if (Math.abs(rBrut) > 25) rBrut = 0;
                }
                roulis = roulis * 0.85 + rBrut * 0.15;
                try { ov.setAttribute('data-roulis', roulis.toFixed(1)); } catch(_e2) {}
                // Pas de + screen.orientation.angle ici: la rotation autour de
                // l'axe camera est deja entierement encodee dans (beta, gamma).
                // Ajouter so introduisait une erreur de 90/180/270 en paysage.
            }
            if (pComputed != null) {
                var p = Math.max(-45, Math.min(45, pComputed));
                smPitch = (smPitch == null) ? p: smPitch * (1 - SMOOTH_PITCH) + p * SMOOTH_PITCH;
                pitch = smPitch + pitchOff;
            }
            if (hd == null) { tick(); return; }
            haveHeading = true;
            setHeading(hd);
            if (manual.style.display !== 'none') manual.style.display = 'none';
        }
        function startOri() {
            // Variables locales pour suivre quelles sources tirent.
            var sawAbs = false;
            var onAbs = function(ev) { sawAbs = true; onOri(ev); };
            // Sur 'deviceorientation', on relaie SEULEMENT si pas de flux abs
            // deja en cours (autrement on l'ignore: doublons + valeurs alpha
            // potentiellement relatives).
            var onMaybe = function(ev) {
                if (sawAbs) return;
                if (typeof ev.webkitCompassHeading === 'number' || ev.absolute === true) {
                    onOri(ev);
                }
            };
            var add = function() {
                window.addEventListener('deviceorientationabsolute', onAbs, true);
                window.addEventListener('deviceorientation', onMaybe, true);
            };
            try {
                if (typeof DeviceOrientationEvent !== 'undefined'
                    && typeof DeviceOrientationEvent.requestPermission === 'function') {
                    DeviceOrientationEvent.requestPermission()
                        .then(function(s) { if (s === 'granted') add(); }).catch(function(){});
                } else add();
            } catch(_e) {}
            // Memoriser les listeners pour pouvoir les retirer dans close()
            onOri._abs = onAbs; onOri._rel = onMaybe;
            // Si pas de cap apres 3 s -> direction manuelle
            setTimeout(function() {
                if (!haveHeading && !dead) {
                    manual.style.top = Math.max(46, hud.offsetHeight) + 'px';
                    manual.style.display = 'block';
                    var mr = manual.querySelector('#pwaCamM'), mv = manual.querySelector('#pwaCamMv');
                    mr.oninput = function() { mv.textContent = mr.value; setHeading(parseInt(mr.value, 10) || 0); };
                }
            }, 3000);
        }
        navigator.mediaDevices && navigator.mediaDevices.getUserMedia
            ? navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: 'environment' } }, audio: false
              }).then(function(s) {
                stream = s; video.srcObject = s; video.play().catch(function(){});
              }).catch(function(e) {
                video.style.background = '#222';
                capEl.textContent = 'Camera indisponible (' + (e && e.name || 'refus') + ')';
              })
            : (capEl.textContent = 'Camera non supportee');
        startOri();
        tick();
        var onResize = function() { sizeCanvas(); schedule(); };
        window.addEventListener('resize', onResize);
        hud.querySelector('#pwaCamList').onclick = function() {
            listOpen = !listOpen;
            list.style.display = listOpen ? 'block' : 'none';
            if (listOpen) refreshList();
        };
        // ----- Filtre par categorie (bouton "Filtres") -----
        var catPane = document.createElement('div');
        catPane.id = 'pwaCamCatPane';
        catPane.style.cssText = 'position:absolute;top:48px;right:8px;z-index:14;'
            + 'background:rgba(20,26,34,0.95);color:#fff;border-radius:10px;'
            + 'padding:6px 6px 8px;font:13px Segoe UI;display:none;'
            + 'box-shadow:0 4px 16px rgba(0,0,0,0.55);min-width:212px;';
        ov.appendChild(catPane);
        var CAT_DEFS = [
            { k: 'peak',    label: 'Sommets',        gl: '▲', col: '#d47540' },
            { k: 'col',     label: 'Cols / brèches', gl: '∨', col: '#9a86c8' },
            { k: 'village', label: 'Villages',       gl: '⌂', col: '#d9544a' },
            { k: 'lac',     label: 'Lacs',           gl: '≈', col: '#5aa8d8' },
            { k: 'river',   label: 'Rivières',       gl: '~', col: '#48bcbc' },
            { k: 'vallee',  label: 'Vallées / versants', gl: '∪', col: '#7fa06a' },
            { k: 'grotte',  label: 'Grottes',        gl: '∩', col: '#7d7d8a' },
            { k: 'rocher',  label: 'Rochers',        gl: '◊', col: '#a8937f' },
            { k: 'cap',     label: 'Caps',           gl: '›', col: '#5f8fb0' },
            { k: 'patri',   label: 'Patrimoine',     gl: '◆', col: '#e0458f' },
            { k: 'cible',   label: 'Mes points',     gl: '●', col: '#2e9e54' }
        ];
        function renderCatPane() {
            // sous la barre du haut, quelle que soit sa hauteur (deux rangs sur telephone)
            catPane.style.top = (Math.max(42, hud.offsetHeight) + 6) + 'px';
            var cc = catCounts();
            var h = '<div style="font-weight:700;font-size:12px;padding:3px 8px 2px;'
                + 'opacity:0.9;">Repères affichés</div>'
                + '<div style="font-size:11px;padding:0 8px 6px;opacity:0.65;">visibles depuis ce point / reçus dans le rayon</div>';
            CAT_DEFS.forEach(function(d) {
                var on = catShow[d.k] !== false;
                h += '<div data-cat="' + d.k + '" style="display:flex;align-items:center;'
                    + 'gap:9px;padding:7px 8px;cursor:pointer;border-radius:6px;'
                    + (on ? '' : 'opacity:0.45;') + '">'
                    + '<span style="flex:1;">' + d.label + '</span>'
                    + '<span style="opacity:0.6;font-size:11px;min-width:18px;'
                    + 'text-align:right;" title="visibles / reçus dans le rayon">' + (cc[d.k] || 0)
                    + ((cc._tot && cc._tot[d.k]) ? ' / ' + cc._tot[d.k] : '') + '</span>'
                    + '<span style="width:34px;height:18px;border-radius:9px;display:block;'
                    + 'position:relative;background:'
                    + (on ? '#fff' : 'rgba(255,255,255,0.25)') + ';">'
                    + '<span style="position:absolute;top:2px;width:14px;height:14px;'
                    + 'border-radius:50%;background:' + (on ? '#262330' : '#fff') + ';'
                    + (on ? 'right:2px;' : 'left:2px;') + '"></span></span></div>';
            });
            catPane.innerHTML = h;
            catPane.querySelectorAll('[data-cat]').forEach(function(row) {
                row.onclick = function() {
                    var k = row.dataset.cat;
                    catShow[k] = (catShow[k] === false);   // bascule
                    try { localStorage.setItem('pwaVScamCats',
                        JSON.stringify(catShow)); } catch(_e) {}
                    buildItems(); placeMiniItems(); renderCatPane(); tick();
                };
            });
        }
        hud.querySelector('#pwaCamCat').onclick = function() {
            var open = (catPane.style.display === 'none');
            catPane.style.display = open ? 'block' : 'none';
            if (open) renderCatPane();
        };
        // Capture photo: compose le flux camera + l'overlay marqueurs +
        // bandeau d'info (cap, position, date). Partage natif si dispo,
        // sinon telechargement.
        function takePhoto() {
            var W = canvas.width, H = canvas.height;
            if (W < 50 || H < 50) { showToast('Camera non prete', 3000); return; }
            var photo = document.createElement('canvas');
            photo.width = W; photo.height = H;
            var pctx = photo.getContext('2d');
            // 1. Fond: frame video (object-fit:cover -> crop conservatif)
            var hasVideo = video && video.videoWidth > 0 && !xrSession;
            if (hasVideo) {
                try {
                    var vw = video.videoWidth, vh = video.videoHeight;
                    var aV = vw / vh, aC = W / H;
                    var sx, sy, sw, sh;
                    if (aV > aC) {
                        sh = vh; sw = vh * aC; sx = (vw - sw) / 2; sy = 0;
                    } else {
                        sw = vw; sh = vw / aC; sx = 0; sy = (vh - sh) / 2;
                    }
                    pctx.drawImage(video, sx, sy, sw, sh, 0, 0, W, H);
                } catch(_e) {
                    pctx.fillStyle = '#0a1420'; pctx.fillRect(0, 0, W, H);
                }
            } else {
                pctx.fillStyle = '#0a1420'; pctx.fillRect(0, 0, W, H);
                if (xrSession) {
                    pctx.fillStyle = 'rgba(255,255,255,0.6)';
                    pctx.font = '600 14px system-ui,sans-serif';
                    pctx.textAlign = 'center'; pctx.textBaseline = 'middle';
                    pctx.fillText('Mode AR: flux camera non capturable',
                        W / 2, H / 2);
                }
            }
            // 2. Overlay marqueurs / silhouette / FOV
            pctx.drawImage(canvas, 0, 0);
            // 3. Mini-carte en bas-gauche: carte Leaflet complete (tuiles
            //    OSM + champ de visibilite 2D + perimetre + marqueurs) +
            //    overlay FOV/Nord. Leaflet ne dessine pas dans un canvas
            //    unique : on rasterise le DOM (tuiles <img>, calque vecteur
            //    <canvas> grace a preferCanvas) en placant chaque element
            //    via son getBoundingClientRect relatif a la mini-carte.
            try {
                var mmW = 130, mmH = 130, mmX = 16, mmY = H - mmH - 16;
                var mapRect = miniMap.getBoundingClientRect();
                var srcW = mapRect.width, srcH = mapRect.height;
                pctx.save();
                roundRect(pctx, mmX, mmY, mmW, mmH, 12);
                pctx.clip();
                pctx.fillStyle = '#202833';
                pctx.fillRect(mmX, mmY, mmW, mmH);
                if (srcW > 2 && srcH > 2) {
                    var sxf = mmW / srcW, syf = mmH / srcH;
                    // Tuiles puis calque vecteur: querySelectorAll renvoie
                    // dans l'ordre du DOM (tile-pane avant overlay-pane),
                    // donc l'empilement z est preserve.
                    var mmNodes = miniLeafDiv.querySelectorAll(
                        'img.leaflet-tile, canvas');
                    for (var mni = 0; mni < mmNodes.length; mni++) {
                        var mnEl = mmNodes[mni];
                        if (mnEl.tagName === 'IMG'
                            && (!mnEl.complete || !mnEl.naturalWidth)) continue;
                        if (mnEl.tagName === 'CANVAS'
                            && (!mnEl.width || !mnEl.height)) continue;
                        var mnR = mnEl.getBoundingClientRect();
                        try {
                            pctx.globalAlpha =
                                parseFloat(mnEl.style.opacity || '1') || 1;
                            pctx.drawImage(mnEl,
                                mmX + (mnR.left - mapRect.left) * sxf,
                                mmY + (mnR.top - mapRect.top) * syf,
                                mnR.width * sxf, mnR.height * syf);
                        } catch(_e) {}
                    }
                    pctx.globalAlpha = 1;
                }
                // Overlay FOV / Nord par-dessus la carte
                pctx.drawImage(miniOverlay, mmX, mmY, mmW, mmH);
                pctx.restore();
                pctx.strokeStyle = 'rgba(255,255,255,0.5)';
                pctx.lineWidth = 1.5;
                roundRect(pctx, mmX, mmY, mmW, mmH, 12);
                pctx.stroke();
            } catch(_e) {}
            // 4. Bandeau info en bas (cap + position + date)
            pctx.save();
            var bandH = 38;
            var grdB = pctx.createLinearGradient(0, H - bandH, 0, H);
            grdB.addColorStop(0, 'rgba(0,0,0,0)');
            grdB.addColorStop(0.4, 'rgba(0,0,0,0.55)');
            grdB.addColorStop(1, 'rgba(0,0,0,0.78)');
            pctx.fillStyle = grdB;
            pctx.fillRect(0, H - bandH, W, bandH);
            pctx.fillStyle = '#fff';
            pctx.font = '700 14px system-ui, -apple-system, "Segoe UI", sans-serif';
            pctx.textAlign = 'right'; pctx.textBaseline = 'bottom';
            var capTxt = 'Cap ' + Math.round(heading) + '° ' + card(heading);
            pctx.fillText(capTxt, W - 12, H - 18);
            pctx.font = '500 11px system-ui, sans-serif';
            pctx.fillStyle = 'rgba(225,235,245,0.85)';
            var dat = new Date().toLocaleString('fr-FR',
                { dateStyle: 'short', timeStyle: 'short' });
            var pos = (res.lat || 0).toFixed(5) + ', ' + (res.lon || 0).toFixed(5);
            pctx.fillText(pos + '  ·  ' + dat, W - 12, H - 4);
            pctx.restore();
            // 5. Flash visuel (feedback)
            var flash = document.createElement('div');
            flash.style.cssText = 'position:absolute;inset:0;background:#fff;'
                + 'pointer-events:none;z-index:99;opacity:0.92;'
                + 'transition:opacity 0.35s ease-out;';
            ov.appendChild(flash);
            requestAnimationFrame(function() {
                flash.style.opacity = '0';
                setTimeout(function() { try { flash.remove(); } catch(_e) {} }, 400);
            });
            // 6. Export blob -> enregistrement direct du fichier (pas de
            // volet de partage: l'utilisateur veut simplement enregistrer
            // la photo, le partage se fait ensuite depuis la galerie).
            try {
                photo.toBlob(function(blob) {
                    if (!blob) { showToast('Capture echouee', 4000); return; }
                    var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
                    var filename = 'vue-camera-' + stamp + '.png';
                    doDownload(blob, filename);
                }, 'image/png', 0.95);
            } catch(_e) {
                showToast('Capture impossible (' + (_e && _e.message || _e) + ')', 5000);
            }
            function doDownload(blob, fn) {
                try {
                    var url = URL.createObjectURL(blob);
                    var a = document.createElement('a');
                    a.href = url; a.download = fn;
                    document.body.appendChild(a); a.click();
                    setTimeout(function() {
                        try { a.remove(); URL.revokeObjectURL(url); } catch(_e) {}
                    }, 1000);
                    showToast('Photo enregistree: ' + fn, 4000);
                } catch(_e) { showToast('Telechargement impossible', 4000); }
            }
        }
        hud.querySelector('#pwaCamPhoto').onclick = takePhoto;
        function nudge(d) {
            headingOffset = ((headingOffset + d + 540) % 360) - 180;
            saveOff(); applyOffset(); tick();
        }
        hud.querySelector('#pwaCamMin').onclick = function() { nudge(-1); };
        hud.querySelector('#pwaCamPlus').onclick = function() { nudge(1); };
        hud.querySelector('#pwaCamRelief').onclick = function() {
            showRelief = !showRelief;
            var b = hud.querySelector('#pwaCamRelief');
            b.style.background = showRelief
                ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.16)';
            schedule();
        };
        // Affinage automatique: capture une frame, detecte le sky/relief
        // par gradient vertical, et trouve le decalage en pixels qui aligne
        // au mieux la silhouette MNT sur les contours reels.
        // CALAGE AUTOMATIQUE SUR L'HORIZON (2026-12-05). La ligne de ciel calculee (rayProf, et
        // l'horizon au-dela du rayon) est recherchee dans l'image de la camera. On en tire d'un
        // coup la correction de cap, celle d'inclinaison et le champ reel de l'objectif.
        // Il tourne seul toutes les 2,5 s tant que la ligne de ciel est lisible ; sinon la
        // boussole reste seule en service. Le bouton "Affiner" le declenche a la demande.
        var cielTab = null;   // angle de la ligne de ciel tous les 0,25 deg (null hors secteur)
        function tableCiel() {
            if (cielTab) return cielTab;
            var rp = (res.rayProf || []).filter(function(q) { return q.sky; })
                .map(function(q) { return [q.bearing, q.sky.ang > -89 ? q.sky.ang : -5]; });
            if (rp.length < 3) return null;
            rp.sort(function(a, b) { return a[0] - b[0]; });
            var far = (res.farSky || []).slice().sort(function(a, b) { return a.bearing - b.bearing; });
            function interp(tab, az, cle, val) {
                // interpolation lineaire entre les deux voisins en azimut ; null si le trou depasse 6 deg
                var n = tab.length, lo = 0, hi = n - 1, m;
                if (az <= cle(tab[0]) || az >= cle(tab[n - 1])) {
                    var a0 = cle(tab[n - 1]) - 360, a1 = cle(tab[0]);
                    var azz = az >= cle(tab[n - 1]) ? az - 360 : az;
                    if (a1 - a0 > 6) return (Math.min(Math.abs(azz - a0), Math.abs(azz - a1)) < 1.5) ? (Math.abs(azz - a0) < Math.abs(azz - a1) ? val(tab[n - 1]) : val(tab[0])) : null;
                    return val(tab[n - 1]) + (val(tab[0]) - val(tab[n - 1])) * (azz - a0) / ((a1 - a0) || 1);
                }
                while (hi - lo > 1) { m = (lo + hi) >> 1; if (cle(tab[m]) <= az) lo = m; else hi = m; }
                var d = cle(tab[hi]) - cle(tab[lo]);
                if (d > 6) return null;
                return val(tab[lo]) + (val(tab[hi]) - val(tab[lo])) * (az - cle(tab[lo])) / (d || 1);
            }
            var t = new Array(1440);
            for (var k = 0; k < 1440; k++) {
                var az = k * 0.25;
                var v = interp(rp, az, function(q) { return q[0]; }, function(q) { return q[1]; });
                if (v != null && far.length > 2) {
                    var fv = interp(far, az, function(q) { return q.bearing; }, function(q) { return q.ang; });
                    if (fv != null && fv > v) v = fv;
                }
                t[k] = v;
            }
            cielTab = t;
            return t;
        }
        function calageHorizon(doux) {
            if (xrSession) return { err: 'Calage indisponible en mode AR (camera prise par ARCore)' };
            if (calibAz != null) return { err: 'Valider d\'abord le calage en cours' };
            if (!haveHeading) return { err: 'Pas de cap' };
            var ciel = tableCiel();
            if (!ciel) return { err: 'Pas de ligne de ciel calculee' };
            var vw = video.videoWidth, vh = video.videoHeight;
            if (!vw || !vh) return { err: 'Camera pas prete' };
            var SW = vw >= vh ? 240 : 180, SH = Math.round(SW * vh / vw);
            var tmp = document.createElement('canvas'); tmp.width = SW; tmp.height = SH;
            var tctx = tmp.getContext('2d', { willReadFrequently: true });
            try { tctx.drawImage(video, 0, 0, SW, SH); } catch(_e) { return { err: 'Capture camera impossible' }; }
            var img;
            try { img = tctx.getImageData(0, 0, SW, SH).data; } catch(_e2) { return { err: 'Capture camera impossible' }; }
            // 1. ligne de ciel de l'image : par colonne, la transition clair (ciel) -> sombre (relief) la plus nette
            var lum = new Float32Array(SW * SH), x, y;
            for (y = 0; y < SH; y++) for (x = 0; x < SW; x++) {
                var ii = (y * SW + x) * 4;
                // le bleu compte davantage : un ciel bleu se detache d'un relief vert ou gris
                lum[y * SW + x] = 0.25 * img[ii] + 0.35 * img[ii + 1] + 0.4 * img[ii + 2];
            }
            var det = new Float32Array(SW), ok = new Uint8Array(SW), force = new Float32Array(SW), fmax = 0, K = 4;
            for (x = 0; x < SW; x++) {
                var bg = -1e9, by = -1;
                for (y = K + 1; y < SH - K - 1; y++) {
                    var au = 0, bas = 0;
                    for (var dy = 1; dy <= K; dy++) { au += lum[(y - dy) * SW + x]; bas += lum[(y + dy) * SW + x]; }
                    var gv = au - bas;
                    if (gv > bg) { bg = gv; by = y; }
                }
                det[x] = by; force[x] = bg; if (bg > fmax) fmax = bg;
            }
            var nOk = 0, seuil = Math.max(fmax * 0.35, 60);
            for (x = 0; x < SW; x++) { if (force[x] >= seuil) { ok[x] = 1; nOk++; } }
            // image trop sombre ou sans contraste (nuit, objectif masque) : aucun calage, pour ne pas
            // s'accrocher a du bruit
            var lumMoy = 0; for (x = 0; x < lum.length; x += 7) lumMoy += lum[x]; lumMoy /= Math.ceil(lum.length / 7);
            if (lumMoy < 28 || fmax < 160) return { err: 'Image trop sombre ou sans contraste' };
            if (nOk < SW * 0.4) return { err: 'Ligne de ciel non lisible dans l\'image' };
            // 2. recherche : cap (autour de la boussole), focale ; l'inclinaison est la mediane des ecarts
            var f0 = (Math.max(SW, SH) / 2) / Math.tan((HFOV_GRAND_COTE / 2) * Math.PI / 180);
            var D2 = Math.PI / 180, cx0 = SW / 2, cy0 = SH / 2;
            var ecarts = new Float32Array(SW);
            function essai(cap, z) {
                var f = f0 * z, n = 0, ymin = 1e9, ymax = -1e9;
                for (var xi = 0; xi < SW; xi++) {
                    if (!ok[xi]) continue;
                    var da = Math.atan2(xi - cx0, f);
                    var az = ((cap + da / D2) % 360 + 360) % 360;
                    var e = ciel[Math.round(az * 4) % 1440];
                    if (e == null) continue;
                    // projection stenope : la hauteur a l'image croit en 1/cos de l'ecart d'azimut
                    var ys = cy0 - f * Math.tan((e - pitch) * D2) / Math.cos(da);
                    ecarts[n++] = det[xi] - ys;
                    if (ys < ymin) ymin = ys; if (ys > ymax) ymax = ys;
                }
                if (n < SW * 0.35) return null;
                var tri = Array.prototype.slice.call(ecarts, 0, n).sort(function(a, b) { return a - b; });
                var med = tri[n >> 1], som = 0;
                for (var q = 0; q < n; q++) som += Math.min(12, Math.abs(tri[q] - med));
                return { cout: som / n, dv: med, n: n, amp: ymax - ymin, f: f };
            }
            var capBase = heading, best = null, costs = [], dh, z, r;
            for (z = 0.8; z <= 1.31; z += 0.1) {
                for (dh = -25; dh <= 25; dh += 0.5) {
                    r = essai(capBase + dh, z);
                    if (!r) continue;
                    costs.push([dh, r.cout]);
                    if (!best || r.cout < best.cout) { best = r; best.dh = dh; best.z = z; }
                }
            }
            if (!best) return { err: 'Pas de correspondance avec le relief calcule' };
            var fin = best;
            for (z = best.z - 0.08; z <= best.z + 0.081; z += 0.02) {
                for (dh = best.dh - 0.6; dh <= best.dh + 0.61; dh += 0.1) {
                    r = essai(capBase + dh, z);
                    if (r && r.cout < fin.cout) { fin = r; fin.dh = dh; fin.z = z; }
                }
            }
            // 3. confiance : ecart residuel faible, relief assez decoupe pour fixer le cap, et pas
            //    d'autre cap (a plus de 4 deg) presque aussi bon
            var pxDeg = fin.f * D2;                      // pixels par degre au centre
            if (fin.cout > Math.max(1.6, 0.6 * pxDeg)) return { err: 'Correspondance peu fiable (ecart ' + (fin.cout / pxDeg).toFixed(1) + ' deg)' };
            var rival = 1e9;
            costs.forEach(function(c) { if (Math.abs(c[0] - fin.dh) > 4 && c[1] < rival) rival = c[1]; });
            var decoupe = fin.amp > 2.5 * pxDeg && rival > fin.cout * 1.35 + 0.3;
            var dPitch = Math.atan2(fin.dv, fin.f) / D2;
            var gain = doux ? 0.6 : 1;
            var out = { cols: fin.n, mse: fin.cout * fin.cout, ecartDeg: fin.cout / pxDeg, delta: 0, dPitch: dPitch * gain, focale: focaleCor, capSeul: !decoupe };
            // l'inclinaison est toujours corrigeable (un horizon plat suffit)
            pitchOff = Math.max(-25, Math.min(25, pitchOff + dPitch * gain));
            if (smPitch != null) pitch = smPitch + pitchOff; else pitch += dPitch * gain;
            if (decoupe) {
                headingOffset = ((headingOffset + fin.dh * gain + 540) % 360) - 180;
                out.delta = fin.dh * gain;
                if (Math.abs(fin.z - focaleCor) > 0.015) {
                    focaleCor = Math.max(0.7, Math.min(1.5, focaleCor + (fin.z - focaleCor) * gain));
                    try { localStorage.setItem('pwaVScamFocale', focaleCor.toFixed(3)); } catch(_e3) {}
                    out.focale = focaleCor;
                    majChamp();
                }
            }
            saveOff(); applyOffset(); tick();
            return out;
        }
        function autoRefine() { return calageHorizon(false); }
        // etat du calage automatique, discret, en bas a droite
        var etatCal = document.createElement('div');
        etatCal.style.cssText = 'position:absolute;right:10px;bottom:10px;z-index:3;pointer-events:none;'
            + 'font:500 11px/1.3 var(--sans,Segoe UI,sans-serif);color:#fff;background:rgba(0,0,0,0.45);'
            + 'padding:3px 9px;border-radius:10px;display:none;';
        ov.appendChild(etatCal);
        var calAutoN = 0, calAutoRate = 0;
        var calAutoTimer = setInterval(function() {
            if (dead) { clearInterval(calAutoTimer); return; }
            if (xrSession || calibAz != null || !haveHeading || document.getElementById('pwaCamCalModal')) return;
            var rc;
            try { rc = calageHorizon(calAutoN > 0); } catch(_e) { rc = { err: 'erreur' }; }
            if (rc && !rc.err) {
                calAutoN++; calAutoRate = 0;
                etatCal.textContent = rc.capSeul ? 'Inclinaison cal\u00E9e sur l\'horizon' : 'Cal\u00E9 sur l\'horizon';
                etatCal.style.display = 'block';
                try { ov.setAttribute('data-calage', JSON.stringify({ n: calAutoN, delta: +rc.delta.toFixed(2), dPitch: +rc.dPitch.toFixed(2), inclinaison: +pitchOff.toFixed(2), focale: +rc.focale.toFixed(3), ecart: +rc.ecartDeg.toFixed(2), capSeul: rc.capSeul })); } catch(_e2) {}
            } else {
                calAutoRate++;
                if (calAutoRate >= 3) { etatCal.textContent = 'Horizon non lisible : boussole seule'; etatCal.style.display = 'block'; }
                try { ov.setAttribute('data-calage-err', (rc && rc.err) || ''); } catch(_e4) {}
            }
        }, 2500);
        hud.querySelector('#pwaCamAuto').onclick = function() {
            var b = hud.querySelector('#pwaCamAuto');
            var oldBg = b.style.background;
            b.style.background = 'rgba(255,255,255,0.42)';
            // Affiche le relief pendant l'affinage (utile pour voir le resultat)
            if (!showRelief) {
                showRelief = true;
                var br = hud.querySelector('#pwaCamRelief');
                if (br) br.style.background = 'rgba(255,255,255,0.42)';
                schedule();
            }
            setTimeout(function() {
                var r = autoRefine();
                b.style.background = oldBg;
                if (r.err) {
                    showToast('Affiner: ' + r.err, 5000);
                } else {
                    var s = (r.delta > 0 ? '+' : '') + r.delta.toFixed(1) + '°';
                    showToast('Affine: ' + s + ' (sur ' + r.cols
                        + ' colonnes, erreur ~' + Math.round(Math.sqrt(r.mse)) + ' px)', 4500);
                }
            }, 80);
        };
        function exitCalib() {
            calibAz = null;
            calibPane.style.display = 'none';
            // Relief reste affiche apres calage (suit le cap maintenant)
            schedule();
            if (hud.querySelector('#pwaCamRelief')) {
                hud.querySelector('#pwaCamRelief').style.background =
                    showRelief ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.16)';
            }
        }
        // Carte des points cardinaux pour un azimut.
        function _calibAzStr(a) {
            return Math.round(a) + '° '
                + ['N','NE','E','SE','S','SO','O','NO'][Math.round(a / 45) % 8];
        }
        // Deplace la silhouette de calage: change l'azimut fige (calibAz)
        // pour que l'utilisateur puisse choisir un autre point de vue et
        // caler sur un relief plus reconnaissable. Met a jour l'affichage
        // (azimut + curseur) puis redessine. Appele par les fleches, le
        // curseur du panneau, et le tap sur la mini-carte.
        function setCalibAz(az) {
            if (calibAz == null) return;
            calibAz = ((Math.round(az) % 360) + 360) % 360;
            var azEl = calibPane.querySelector('#pwaCamCalibAz');
            if (azEl) azEl.textContent = _calibAzStr(calibAz);
            var sl = calibPane.querySelector('#pwaCamCalibSl');
            if (sl && parseInt(sl.value, 10) !== calibAz) sl.value = String(calibAz);
            schedule();
        }
        // Entre dans le mode calage silhouette: la silhouette du relief
        // calcule est figee a l'azimut calibAz ; l'utilisateur tourne le
        // telephone pour la faire coincider avec le relief reel, puis valide.
        // La silhouette est DEPLACABLE (curseur / fleches / tap mini-carte)
        // pour choisir un autre point de vue de calage. Appele a l'ouverture
        // (opts.calibAz) ou depuis le modal Calibrer.
        function enterCalib(az) {
            calibAz = ((az % 360) + 360) % 360;
            showRelief = true;
            calibPane.style.display = 'block';
            var btnCss = 'background:rgba(255,255,255,0.2);color:#fff;'
                + 'border:1px solid rgba(255,255,255,0.45);border-radius:6px;'
                + 'padding:4px 12px;cursor:pointer;font:700 15px var(--sans,Segoe UI,sans-serif);line-height:1;';
            calibPane.innerHTML = '<div style="font-weight:700;font-size:14px;'
                + 'margin-bottom:6px;">Calage sur la perspective — azimut '
                + '<span id="pwaCamCalibAz">' + _calibAzStr(calibAz) + '</span></div>'
                + '<div style="font-size:12px;opacity:0.95;margin-bottom:8px;">'
                + 'Tourner le téléphone pour que le relief réel épouse la '
                + 'silhouette. Déplacer la silhouette (curseur, flèches ou '
                + 'toucher sur la mini-carte) pour caler sur un relief plus reconnaissable.</div>'
                + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">'
                + '<button id="pwaCamCalibL" title="Tourner la silhouette vers la gauche" '
                + 'style="' + btnCss + '">◄</button>'
                + '<input type="range" id="pwaCamCalibSl" min="0" max="359" step="1" '
                + 'value="' + calibAz + '" style="flex:1;">'
                + '<button id="pwaCamCalibR" title="Tourner la silhouette vers la droite" '
                + 'style="' + btnCss + '">►</button></div>'
                + '<div style="display:flex;align-items:center;gap:8px;font-size:12px;'
                + 'margin-bottom:7px;"><span style="width:88px;">Hauteur</span>'
                + '<input type="range" id="pwaCamCalibV" min="-35" max="35" step="1" '
                + 'value="' + Math.round(reliefVOff * 100) + '" style="flex:1;"></div>'
                + '<div style="display:flex;align-items:center;gap:8px;font-size:12px;'
                + 'margin-bottom:10px;"><span style="width:88px;">Zoom relief</span>'
                + '<input type="range" id="pwaCamCalibZ" min="40" max="180" step="1" '
                + 'value="' + Math.round(reliefZoom * 100) + '" style="flex:1;"></div>'
                + '<div style="display:flex;gap:8px;justify-content:flex-end;'
                + 'flex-wrap:wrap;">'
                + '<button id="pwaCamCalibRst" style="background:rgba(255,255,255,0.16);'
                + 'color:#fff;border:1px solid rgba(255,255,255,0.4);border-radius:6px;'
                + 'padding:8px 12px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);'
                + 'margin-right:auto;">Réinitialiser</button>'
                + '<button id="pwaCamCalibX" style="background:rgba(255,255,255,0.16);'
                + 'color:#fff;border:1px solid rgba(255,255,255,0.4);border-radius:6px;'
                + 'padding:8px 14px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">'
                + 'Annuler le calage</button>'
                + '<button id="pwaCamCalibOk" style="background:#fff;color:#262330;'
                + 'border:none;border-radius:6px;padding:8px 14px;cursor:pointer;'
                + 'font:700 13px var(--sans,Segoe UI,sans-serif);">✓ Caler ici</button></div>';
            calibPane.querySelector('#pwaCamCalibX').onclick = exitCalib;
            calibPane.querySelector('#pwaCamCalibOk').onclick = function() {
                // headingOffset tel que (rawHeading + offset) % 360 = calibAz
                var target = calibAz;
                headingOffset = ((target - rawHeading + 540) % 360) - 180;
                saveOff(); applyOffset(); tick();
                exitCalib();
            };
            var sl = calibPane.querySelector('#pwaCamCalibSl');
            if (sl) sl.oninput = function() { setCalibAz(parseInt(this.value, 10) || 0); };
            calibPane.querySelector('#pwaCamCalibL').onclick = function() {
                setCalibAz(calibAz - 5);
            };
            calibPane.querySelector('#pwaCamCalibR').onclick = function() {
                setCalibAz(calibAz + 5);
            };
            // Decalage vertical de la silhouette (alignement de l'horizon).
            var vSl = calibPane.querySelector('#pwaCamCalibV');
            if (vSl) vSl.oninput = function() {
                reliefVOff = (parseInt(this.value, 10) || 0) / 100;
                try { localStorage.setItem('pwaVScamReliefVOff',
                    String(reliefVOff)); } catch(_e) {}
                schedule();
            };
            // Zoom de la silhouette (la faire coller au champ camera reel).
            var zSl = calibPane.querySelector('#pwaCamCalibZ');
            if (zSl) zSl.oninput = function() {
                reliefZoom = (parseInt(this.value, 10) || 100) / 100;
                try { localStorage.setItem('pwaVScamReliefZoom',
                    String(reliefZoom)); } catch(_e) {}
                schedule();
            };
            // Reinitialiser le calage du relief: zoom 100 %, decalage 0,
            // retour a la vue par defaut. Reconstruit le panneau.
            calibPane.querySelector('#pwaCamCalibRst').onclick = function() {
                reliefZoom = 1; reliefVOff = 0;
                try {
                    localStorage.removeItem('pwaVScamReliefZoom');
                    localStorage.removeItem('pwaVScamReliefVOff');
                } catch(_e) {}
                enterCalib(calibAz);
                showToast('Calage du relief reinitialise', 2500);
            };
            // Etat visuel du bouton Relief: actif et verrouille en mode calage
            var b = hud.querySelector('#pwaCamRelief');
            if (b) b.style.background = 'rgba(255,255,255,0.42)';
            schedule();
        }
        if (calibAz != null) enterCalib(calibAz);
        // Calibrage: choisir un element visible que l'utilisateur pointe au
        // centre de l'ecran -> on aligne le cap sur sa direction connue.
        hud.querySelector('#pwaCamCal').onclick = function() {
            // Bascule: si le modal de calibrage est deja ouvert, le refermer
            // au lieu d'en empiler un second a chaque clic.
            var existing = ov.querySelector('#pwaCamCalModal');
            if (existing) { existing.remove(); return; }
            var cm = document.createElement('div');
            cm.id = 'pwaCamCalModal';
            cm.style.cssText = 'position:absolute;inset:' + Math.max(46, hud.offsetHeight) + 'px 0 0 0;background:rgba(0,0,0,0.78);'
                + 'color:#fff;padding:10px 12px;overflow:auto;font:13px Segoe UI;z-index:12;';
            var sorted = items.slice().map(function(it) {
                it._cof = ((it.bearing - rawHeading + 540) % 360) - 180; return it;
            }).sort(function(a, b) { return Math.abs(a._cof) - Math.abs(b._cof) || a.dist - b.dist; });
            var gl = { peak: '▲', patri: '◆', cible: '●',
                       col: '∨', village: '⌂', lac: '≈', river: '~' };
            // Azimut solaire courant (formule NOAA simplifiee, ~0.5 deg)
            // Permet de caler le cap meme sans repere identifie: il suffit
            // de pointer le soleil (ou sa direction sous nuages legers).
            var sun = _vsSunAzEl(new Date(), res.lat, res.lon);
            var sunRow = '';
            if (sun.alt > -2) {
                var sCol = sun.alt > 0 ? '#f5b800' : '#a98a3b';
                sunRow = '<div id="pwaCamCalSun" class="pwaCamCalRow" '
                    + 'style="display:flex;gap:8px;align-items:center;padding:10px 4px;'
                    + 'background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.28);'
                    + 'border-radius:6px;margin-bottom:6px;cursor:pointer;">'
                    + '<span style="flex:1;"><b>Aligner sur le Soleil</b>'
                    + '<div style="font-size:11px;opacity:0.85;">Pointer le téléphone '
                    + 'vers le soleil et toucher ici. Azimut calculé : '
                    + sun.az.toFixed(1) + '° · hauteur '
                    + sun.alt.toFixed(1) + '°' + (sun.alt < 0 ? ' (sous l\'horizon)' : '')
                    + '</div></span></div>';
            }
            var northRow = '<div id="pwaCamCalNorth" class="pwaCamCalRow" '
                + 'style="display:flex;gap:8px;align-items:center;padding:10px 4px;'
                + 'background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.28);'
                + 'border-radius:6px;margin-bottom:6px;cursor:pointer;">'
                + '<span style="flex:1;"><b>Pointer vers le Nord</b>'
                + '<div style="font-size:11px;opacity:0.85;">Tenir le téléphone vers '
                + 'le Nord (boussole, sens du soleil), puis toucher ici.'
                + '</div></span></div>';
            var walkRow = '<div id="pwaCamCalWalk" class="pwaCamCalRow" '
                + 'style="display:flex;gap:8px;align-items:center;padding:10px 4px;'
                + 'background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.28);'
                + 'border-radius:6px;margin-bottom:6px;cursor:pointer;">'
                + '<span style="flex:1;"><b>Estimer en marchant (environ 15 m)</b>'
                + '<div style="font-size:11px;opacity:0.85;">Tenir le téléphone droit devant soi '
                + '(caméra vers l\'avant) et marcher en ligne droite. Le GPS déduit le cap '
                + 'de la trajectoire : aucun repère ni soleil nécessaire.'
                + '</div></span></div>';
            // Calage sur la silhouette du relief calcule: disponible des que
            // la vue porte un viewshed (res.rayProf). Azimut = perspective de
            // la vue (res.perspAz) si definie, sinon le cap courant.
            var hasRelief = !!(res.rayProf && res.rayProf.length);
            var calibViewAz = (typeof res.perspAz === 'number' && isFinite(res.perspAz))
                ? ((res.perspAz % 360) + 360) % 360 : null;
            var viewRow = '';
            if (hasRelief) {
                var vAzTxt = calibViewAz != null
                    ? 'azimut ' + Math.round(calibViewAz) + '°'
                    : 'cap actuel';
                viewRow = '<div id="pwaCamCalView" class="pwaCamCalRow" '
                    + 'style="display:flex;gap:8px;align-items:center;padding:10px 4px;'
                    + 'background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.28);'
                    + 'border-radius:6px;margin-bottom:6px;cursor:pointer;">'
                    + '<span style="flex:1;"><b>Caler sur la silhouette du relief</b>'
                    + '<div style="font-size:11px;opacity:0.85;">Superposer la '
                    + 'silhouette du relief calculé (' + vAzTxt + ') et tourner '
                    + 'le téléphone pour la faire coïncider avec le relief réel.'
                    + '</div></span></div>';
            }
            cm.innerHTML = '<div style="font-weight:600;margin-bottom:6px;">'
                + 'Calibrage du cap</div>'
                + '<div style="font-size:11px;opacity:0.85;margin-bottom:8px;">'
                + 'Plusieurs manières, au choix.</div>'
                + viewRow + walkRow + northRow + sunRow
                + (sorted.length ? '<div style="font-size:11px;opacity:0.7;margin:8px 0 4px;">'
                    + 'Reperes visibles (tries par proximite angulaire)</div>' : '')
                + (sorted.length ? sorted.slice(0, 30).map(function(it, idx) {
                    var col = _vsPtCol(it.kind, it.dist, R);
                    return '<div data-i="' + idx + '" class="pwaCamCalRow" '
                        + 'style="display:flex;gap:8px;align-items:center;padding:8px 4px;'
                        + 'border-bottom:1px solid rgba(255,255,255,0.12);cursor:pointer;">'
                        + '<span style="width:14px;color:' + col + ';">'
                        + (gl[it.kind] || '●') + '</span>'
                        + '<span style="flex:1;">' + escapeHtml(it.name) + '</span>'
                        + '<span style="color:#b0bec5;font-size:11px;">'
                        + dTxt(it.dist) + ' · azimut ' + Math.round(it.bearing) + '°</span></div>';
                  }).join('') : '<div style="opacity:0.7;">Aucun element visible.</div>')
                + '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">'
                + '<button id="pwaCamCalReset" style="background:rgba(255,255,255,0.16);color:#fff;border:1px solid rgba(255,255,255,0.4);'
                + 'border-radius:6px;padding:7px 12px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">'
                + 'Réinitialiser (décalage 0°)</button>'
                + '<span style="flex:1"></span>'
                + '<button id="pwaCamCalX" style="background:#fff;color:#262330;border:1px solid #aeb4b2;'
                + 'border-radius:6px;padding:7px 12px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">'
                + 'Annuler</button></div>';
            ov.appendChild(cm);
            function closeCal() { cm.remove(); }
            cm.querySelector('#pwaCamCalX').onclick = closeCal;
            cm.querySelector('#pwaCamCalReset').onclick = function() {
                headingOffset = 0; saveOff(); applyOffset(); tick(); closeCal();
            };
            function alignTo(targetAz) {
                headingOffset = ((targetAz - capStable() + 540) % 360) - 180;
                saveOff(); applyOffset(); tick(); closeCal();
            }
            var nrow = cm.querySelector('#pwaCamCalNorth');
            if (nrow) nrow.onclick = function() { alignTo(0); };
            var srow = cm.querySelector('#pwaCamCalSun');
            if (srow) srow.onclick = function() { alignTo(sun.az); };
            var wrow = cm.querySelector('#pwaCamCalWalk');
            if (wrow) wrow.onclick = function() { closeCal(); _vsCalibrateByWalk(ov, alignTo); };
            var vrow = cm.querySelector('#pwaCamCalView');
            if (vrow) vrow.onclick = function() {
                closeCal();
                enterCalib(calibViewAz != null ? calibViewAz: heading);
            };
            cm.querySelectorAll('.pwaCamCalRow').forEach(function(rw) {
                if (!rw.hasAttribute('data-i')) return;
                rw.onclick = function() {
                    var it = sorted[parseInt(rw.dataset.i, 10)];
                    if (!it) return;
                    alignTo(it.bearing);
                };
            });
        };
        // -------- Phase 2 : WebXR immersive-ar (Android Chrome) --------
        // ARCore fournit un cap stabilise par vision (visual-inertial
        // odometry) : ~0.5 deg de stabilite, vs 5-20 deg pour le
        // magnetometre seul. On garde le meme pipeline de rendu, on
        // remplace juste la source du couple (yaw, pitch).
        var xrSession = null, xrRefSpace = null, xrGl = null, xrGlCv = null;
        var smoothBeforeXR = SMOOTH;
        if (navigator.xr && navigator.xr.isSessionSupported) {
            try {
                navigator.xr.isSessionSupported('immersive-ar').then(function(ok) {
                    if (ok && !dead) {
                        var b = hud.querySelector('#pwaCamXR');
                        if (b) b.style.display = '';
                    }
                }).catch(function() {});
            } catch(_e) {}
        }
        // Cap magneto memorise juste avant le passage en XR: sert a caler
        // ARCore sur la boussole a la 1ere frame (pre-calage automatique).
        var xrInitTargetMag = null;
        function _xrLoop(t, frame) {
            if (dead || !xrSession) return;
            var pose = frame.getViewerPose(xrRefSpace);
            if (pose) {
                var m = pose.transform.matrix;
                // forward de la camera = -Z de sa base, en world space
                var fx = -m[8], fy = -m[9], fz = -m[10];
                var horiz = Math.sqrt(fx * fx + fz * fz);
                var yawDeg = (Math.atan2(fx, -fz) * 180 / Math.PI + 360) % 360;
                var pchDeg = Math.atan2(fy, horiz) * 180 / Math.PI;
                pitch = Math.max(-45, Math.min(45, pchDeg));
                haveHeading = true;
                // FOV horizontal reel depuis la matrice de projection ARCore
                // (m[0] = 1 / tan(hfov/2) pour une projection symetrique).
                var v0 = pose.views && pose.views[0];
                if (v0 && v0.projectionMatrix && v0.projectionMatrix[0]) {
                    var hf = Math.atan(1 / v0.projectionMatrix[0]) * 2 * 180 / Math.PI;
                    if (hf > 30 && hf < 100) hfov = hf;
                }
                // Pre-calage: a la 1ere frame valide, on aligne l'offset
                // pour que le cap affiche = cap magneto memorise.
                if (xrInitTargetMag != null) {
                    headingOffset = ((xrInitTargetMag - yawDeg + 540) % 360) - 180;
                    xrInitTargetMag = null;
                    // pas de saveOff() : on ne persiste pas l'offset XR
                }
                setHeading(yawDeg);
            }
            xrSession.requestAnimationFrame(_xrLoop);
        }
        function _xrFinish(sess) {
            sess.updateRenderState({ baseLayer: new XRWebGLLayer(sess, xrGl) });
            sess.requestReferenceSpace('local').then(function(rs) {
                xrRefSpace = rs;
                sess.requestAnimationFrame(_xrLoop);
            });
        }
        function startXR() {
            if (!navigator.xr) return;
            // Memorise l'etat magneto AVANT que les listeners soient retires.
            // - savedMagOffset: offset magneto persistant -> sera restaure a la fin de session
            // - magCapNow : cap corrige courant -> servira de cible pour pre-caler ARCore
            var savedMagOffset = headingOffset;
            var magCapNow = haveHeading ? heading: null;
            navigator.xr.requestSession('immersive-ar', {
                requiredFeatures: ['local'],
                optionalFeatures: ['dom-overlay'],
                domOverlay: { root: ov }
            }).then(function(sess) {
                xrSession = sess;
                // Couper l'ancien flux camera (la session XR en prend le controle)
                // et les listeners boussole (remplaces par la pose ARCore).
                try { if (onOri._abs) window.removeEventListener('deviceorientationabsolute', onOri._abs, true); } catch(_e) {}
                try { if (onOri._rel) window.removeEventListener('deviceorientation', onOri._rel, true); } catch(_e) {}
                try { if (stream) stream.getTracks().forEach(function(t) { t.stop(); }); } catch(_e) {}
                stream = null;
                video.style.visibility = 'hidden';
                // ARCore demarre dans une orientation arbitraire mais on l'aligne
                // automatiquement sur le cap magneto a la 1ere frame valide
                // (xrInitTargetMag est lu par _xrLoop). On NE clobber PAS l'offset
                // magneto sauve sur disque (savedMagOffset restauree a la fin).
                smX = null; smY = null; smPitch = null; lastShownCap = null;
                xrInitTargetMag = magCapNow;
                headingOffset = 0; // valeur intermediaire, ecrasee a la 1ere frame
                // Smoothing tres faible en XR: ARCore est deja stable, le
                // gros lissage casse la reactivite. 0.45 = ~3 frames de lag.
                smoothBeforeXR = SMOOTH; SMOOTH = 0.45;
                // Couche WebGL minimale (XR exige une baseLayer GL meme avec
                // dom-overlay actif ; on la cache, le navigateur peint la
                // camera derriere notre <div> directement).
                xrGlCv = document.createElement('canvas');
                xrGlCv.style.cssText = 'position:absolute;width:1px;height:1px;'
                    + 'opacity:0;pointer-events:none;';
                ov.appendChild(xrGlCv);
                xrGl = xrGlCv.getContext('webgl', { xrCompatible: true })
                    || xrGlCv.getContext('experimental-webgl', { xrCompatible: true });
                if (xrGl && xrGl.makeXRCompatible) {
                    xrGl.makeXRCompatible().then(function() { _xrFinish(sess); })
                        .catch(function() { _xrFinish(sess); });
                } else { _xrFinish(sess); }
                // Bandeau d'invite: si la boussole etait deja calee (offset
                // magneto sauve), l'AR demarre dans le meme cap -> on n'invite
                // a recalibrer qu'au besoin. Sinon, indiquer comment caler.
                var hint = document.createElement('div');
                hint.style.cssText = 'position:absolute;top:46px;left:50%;'
                    + 'transform:translateX(-50%);background:rgba(0,0,0,0.75);'
                    + 'color:#fff;font:600 12px var(--sans,Segoe UI,sans-serif);padding:6px 10px;'
                    + 'border-radius:6px;z-index:3;max-width:90%;text-align:center;';
                hint.textContent = (magCapNow != null)
                    ? 'Mode AR : calé sur la boussole. « Calibrer » permet d\'affiner.'
                    : 'Mode AR, sans boussole : ouvrir « Calibrer » et choisir Soleil ou Repère.';
                ov.appendChild(hint);
                setTimeout(function() { try { hint.remove(); } catch(_e) {} }, 6500);
                var xrBtn = hud.querySelector('#pwaCamXR');
                if (xrBtn) { xrBtn.style.background = '#5d8b3f';
                    xrBtn.textContent = 'AR ●'; }
                sess.addEventListener('end', function() {
                    xrSession = null; xrRefSpace = null;
                    try { if (xrGlCv) xrGlCv.remove(); } catch(_e) {}
                    xrGlCv = null; xrGl = null;
                    SMOOTH = smoothBeforeXR;
                    // Restaure l'offset magneto sauvegarde (l'offset XR
                    // calcule pendant la session etait specifique a ARCore).
                    headingOffset = savedMagOffset;
                    xrInitTargetMag = null;
                    smX = null; smY = null; smPitch = null; lastShownCap = null;
                    saveOff();
                    if (dead) return;
                    video.style.visibility = '';
                    var bx = hud.querySelector('#pwaCamXR');
                    if (bx) { bx.style.background = '#1e3a5f'; bx.textContent = 'AR'; }
                    // Reprise du mode camera classique
                    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
                        navigator.mediaDevices.getUserMedia({
                            video: { facingMode: { ideal: 'environment' } }, audio: false
                        }).then(function(s) {
                            stream = s; video.srcObject = s;
                            video.play().catch(function(){});
                        }).catch(function() {});
                    }
                    // Reactive les listeners filtres (memes wrappers que startOri)
                    startOri();
                });
            }).catch(function(e) {
                alert('Mode AR indisponible: ' + (e && e.message || e));
            });
        }
        hud.querySelector('#pwaCamXR').onclick = function() {
            if (xrSession) { try { xrSession.end(); } catch(_e) {} }
            else startXR();
        };
        function close() {
            dead = true;
            if (raf) cancelAnimationFrame(raf);
            window.removeEventListener('resize', onResize);
            try { if (onOri._abs) window.removeEventListener('deviceorientationabsolute', onOri._abs, true); } catch(_e) {}
            try { if (onOri._rel) window.removeEventListener('deviceorientation', onOri._rel, true); } catch(_e) {}
            if (xrSession) { try { xrSession.end(); } catch(_e) {} xrSession = null; }
            try { if (stream) stream.getTracks().forEach(function(t) { t.stop(); }); } catch(_e) {}
            try { if (miniLMap) { miniLMap.remove(); miniLMap = null; } } catch(_e) {}
            try { res._setCamItems = null; } catch(_e) {}
            try { camStyle.remove(); } catch(_e) {}
            ov.remove();
        }
        hud.querySelector('#pwaCamX').onclick = close;
    }

    // IndexedDB: vues sauvegardees
    function _vsDbPut(v) {
        return openDb().then(function(db) {
            return new Promise(function(res, rej) {
                var tx = db.transaction(VS_STORE, 'readwrite');
                var rq = tx.objectStore(VS_STORE).put(v);
                rq.onsuccess = function() { res(); }; rq.onerror = function() { rej(rq.error); };
            });
        });
    }
    function _vsDbAll() {
        return openDb().then(function(db) {
            return new Promise(function(res) {
                var tx = db.transaction(VS_STORE, 'readonly');
                var rq = tx.objectStore(VS_STORE).getAll();
                rq.onsuccess = function() { res(rq.result || []); };
                rq.onerror = function() { res([]); };
            });
        }).catch(function() { return []; });
    }
    function _vsDbGet(id) {
        return openDb().then(function(db) {
            return new Promise(function(res) {
                var tx = db.transaction(VS_STORE, 'readonly');
                var rq = tx.objectStore(VS_STORE).get(id);
                rq.onsuccess = function() { res(rq.result || null); };
                rq.onerror = function() { res(null); };
            });
        }).catch(function() { return null; });
    }
    function _vsDbDel(id) {
        return openDb().then(function(db) {
            return new Promise(function(res, rej) {
                var tx = db.transaction(VS_STORE, 'readwrite');
                var rq = tx.objectStore(VS_STORE).delete(id);
                rq.onsuccess = function() { res(); }; rq.onerror = function() { rej(rq.error); };
            });
        });
    }

    function _vsLayerName(l) {
        try {
            if (l.options && l.options.title) return String(l.options.title);
            var c = (l.getTooltip && l.getTooltip() && l.getTooltip().getContent())
                || (l.getPopup && l.getPopup() && l.getPopup().getContent()) || '';
            if (typeof c !== 'string' && c && c.innerText) c = c.innerText;
            c = String(c).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            return c.slice(0, 40);
        } catch(_e) { return ''; }
    }
    // Nom AFFICHE d'un point. Pour un point perso (feature collaborative),
    // on prend le vrai champ "name" de la feature (via customFeaturesData /
    // featureId) -> SANS la categorie ni le reste du popup, pour ne pas
    // surcharger la vue tangentielle.
    function _vsFeatName(l) {
        try {
            if (l && l.featureId != null && Array.isArray(window.customFeaturesData)) {
                for (var i = 0; i < window.customFeaturesData.length; i++) {
                    var f = window.customFeaturesData[i];
                    if (f && f.id === l.featureId)
                        return String(f.name || f.nom || '').trim().slice(0, 48)
                            || _vsLayerName(l);
                }
            }
        } catch(_e) {}
        var n = _vsLayerName(l);
        if (l && l._customCategory) {  // retirer la categorie du blob popup
            var cat = String(l._customCategory);
            n = n.split(cat).join(' ').replace(/^[\s\-–—:|]+/, '')
                 .replace(/[\s\-–—:|]+$/, '').replace(/\s+/g, ' ').trim();
        }
        return n.slice(0, 40);
    }
    // Points proches (marqueurs Leaflet) dans le rayon, hors couche viewshed.
    // Un marqueur de feature collaborative ("point perso") porte _customCategory ;
    // les autres marqueurs sont des toponymes. La projection sur la vue depend
    // des choix utilisateur (showPerso / showTopo).
    function _vsCollectTargets(map, lat, lon, radiusM, showPerso, showTopo) {
        if (!showPerso && !showTopo) return [];
        var t = [];
        map.eachLayer(function(l) {
            try {
                if (!l || !l.getLatLng) return;
                if (typeof l.getChildCount === 'function') return;  // amas de cluster
                if (_vsLayer && _vsLayer.hasLayer && _vsLayer.hasLayer(l)) return;
                var isPerso = (l._customCategory != null);
                if (isPerso ? !showPerso: !showTopo) return;
                var ll = l.getLatLng();
                if (!ll) return;
                var d = _vsDist(lat, lon, ll.lat, ll.lng);
                if (d < 25 || d > radiusM) return;  // exclut l'observateur lui-meme
                t.push({ lat: ll.lat, lon: ll.lng, dist: d,
                         name: isPerso ? _vsFeatName(l) : _vsLayerName(l),
                         perso: isPerso });
            } catch(_e) {}
        });
        t.sort(function(a, b) { return a.dist - b.dist; });
        return t.slice(0, 80);
    }

    // Noms de montagnes/sommets dans le rayon, projetes sur la vue tangentielle.
    // Reperes identifiables visibles depuis le point de vue, via OpenStreetMap
    // (API Overpass, sans cle, bien couverte sur la Corse) :
    //  - sommets et volcans (natural=peak/volcano), UNIQUEMENT NOMMES ;
    //  - cols et breches (natural=saddle, mountain_pass) ;
    //  - villages et hameaux (place=town/village/hamlet) ;
    //  - lacs et plans d'eau nommes (natural=water) ;
    //  - rivieres et cours d'eau nommes (waterway), marques au point de la
    //    ligne le plus proche de l'observateur.
    // Reseau requis (deja le cas pour l'altimetrie). Echec silencieux.
    function _vsFetchPeaks(res, done) {
        // sortie : au premier passage, la suite normale (done) ; au second (cours d'eau arrives
        // apres coup), une simple mise a jour de la vue, de la camera et de la carte
        var premierFait = false, apres = null;
        var sortie = function(arr) {
            res.peaks = arr || []; premierFait = true;
            if (done) done(res.peaks);
            if (apres) { var f = apres; apres = null; f(); }
        };
        function fin(arr) { sortie(arr); }
        function suiteEaux(arr) {
            if (!arr || !arr.length) { res.peaksEau = 'fait'; if (typeof res._setInfo === 'function') res._setInfo(); return; }
            var deja = {};
            (res.peaks || []).forEach(function(q) { deja[q.nature + '|' + q.name] = 1; });
            res.peaks = arr; res.peaksEau = 'fait';
            try {
                if (_vsLayer && _vsLast === res) {
                    arr.forEach(function(q) {
                        if (deja[q.nature + '|' + q.name]) return;
                        L.circleMarker([q.lat, q.lon], { radius: 4, weight: 2, color: '#fff', fillColor: _vsPeakDotCol(q), fillOpacity: 1 })
                            .bindPopup(_vsPeakGlyph(q.nature) + ' ' + escapeHtml(q.name) + '<br>' + (q.visible ? 'VISIBLE' : 'masque') + ' · ' + Math.round(q.dist) + ' m').addTo(_vsLayer);
                    });
                }
                res.panoramaURL = _vsBuildPanorama(res);
                res.perspectiveURL = _vsBuildPanoramaPerspective(res);
            } catch(_e) {}
            if (typeof res._setPano === 'function') res._setPano();
            if (typeof res._setCamItems === 'function') res._setCamItems();
        }
        var b = res.bounds, rp = res.rayProf;
        if (!b || !rp) { fin([]); return; }
        var s = b[0][0], w = b[0][1], n = b[1][0], e = b[1][1];
        var bbox = s.toFixed(5) + ',' + w.toFixed(5) + ','
            + n.toFixed(5) + ',' + e.toFixed(5);
        var qPoints = '[out:json][timeout:25];('
            + 'node["natural"="peak"]["name"](' + bbox + ');'
            + 'node["natural"="volcano"]["name"](' + bbox + ');'
            + 'node["natural"="saddle"](' + bbox + ');'
            + 'node["mountain_pass"="yes"](' + bbox + ');'
            + 'node["place"~"^(town|village|hamlet)$"](' + bbox + ');'
            + 'node["natural"="water"]["name"](' + bbox + ');'
            + 'node["natural"="cave_entrance"]["name"](' + bbox + ');'
            + ');out;';
        var qEaux = '[out:json][timeout:25];('
            + 'way["natural"="water"]["name"](' + bbox + ');'
            + 'way["waterway"~"^(river|stream|canal)$"]["name"](' + bbox + ');'
            + ');out geom;';
        // Point de la polyligne le plus proche de l'observateur (espace
        // planaire local) -> situe un cours d'eau lineaire par son point
        // le plus proche. centroid() -> point representatif d'une surface.
        function nearestOnLine(geom) {
            if (!geom || geom.length < 2) {
                return (geom && geom[0]) ? [geom[0].lat, geom[0].lon] : null;
            }
            var cl = Math.cos(res.lat * Math.PI / 180);
            var best = null, bd2 = Infinity;
            for (var i = 0; i + 1 < geom.length; i++) {
                var ax = (geom[i].lon - res.lon) * cl, ay = geom[i].lat - res.lat;
                var bx = (geom[i + 1].lon - res.lon) * cl, by = geom[i + 1].lat - res.lat;
                var dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
                var t = l2 > 0 ? -(ax * dx + ay * dy) / l2 : 0;
                t = Math.max(0, Math.min(1, t));
                var px = ax + t * dx, py = ay + t * dy, d2 = px * px + py * py;
                if (d2 < bd2) { bd2 = d2; best = [res.lat + py, res.lon + px / cl]; }
            }
            return best;
        }
        function centroid(geom) {
            if (!geom || !geom.length) return null;
            var sla = 0, slo = 0;
            for (var i = 0; i < geom.length; i++) { sla += geom[i].lat; slo += geom[i].lon; }
            return [sla / geom.length, slo / geom.length];
        };
        // Interroge les serveurs dans l'ordre (deux tours) ; rend la liste des elements, ou null.
        function charge(qq, idx, suite) {
            if (idx >= VS_OVERPASS.length * 2) { suite(null); return; }
            var ac = (typeof AbortController === 'function') ? new AbortController() : null;
            var to = setTimeout(function() { try { ac && ac.abort(); } catch(_e) {} }, 20000);
            var suivant = function() { clearTimeout(to); setTimeout(function() { charge(qq, idx + 1, suite); }, idx === VS_OVERPASS.length - 1 ? 1500 : 0); };
            fetch(VS_OVERPASS[idx % VS_OVERPASS.length] + '?data=' + encodeURIComponent(qq),
                  ac ? { signal: ac.signal } : undefined)
                .then(function(r) { return r.ok ? r.text() : null; })
                .then(function(tx) {
                    // une reponse qui n'est pas du JSON avec sa liste d'elements est un echec
                    var j = null;
                    try { j = tx ? JSON.parse(tx) : null; } catch(_e) { j = null; }
                    if (j && !Array.isArray(j.elements)) j = null;
                    if (j && !j.elements.length && j.remark) j = null;   // delai depasse cote serveur
                    if (!j) { suivant(); return; }
                    clearTimeout(to); suite(j.elements);
                }).catch(function() { suivant(); });
        }
        function traite(els) {
                    var cand = [];
                    els.forEach(function(el) {
                        var tg = el.tags || {};
                        var nature, nm = tg.name, eleInName = false;
                        // Nature de l'element.
                        if (tg.waterway) nature = 'river';
                        else if (tg.place) nature = 'village';
                        else if (tg.natural === 'water') nature = 'water';
                        else if (tg.natural === 'saddle' || tg.mountain_pass === 'yes') nature = 'col';
                        else if (tg.natural === 'valley') nature = 'vallee';
                        else if (tg.natural === 'cave_entrance') nature = 'grotte';
                        else if (tg.natural === 'rock') nature = 'rocher';
                        else if (tg.natural === 'cape') nature = 'cap';
                        else if (tg.natural === 'volcano') nature = 'volcano';
                        else if (tg.natural === 'peak') nature = 'peak';
                        else return;
                        // Position: noeud -> coords ; cours d'eau -> point le
                        // plus proche de la ligne ; surface -> centroide.
                        var pt;
                        if (el.type === 'node') pt = [el.lat, el.lon];
                        else if (nature === 'river') pt = nearestOnLine(el.geometry);
                        else pt = centroid(el.geometry);
                        if (!pt || pt[0] == null || pt[1] == null) return;
                        var lat = pt[0], lon = pt[1];
                        var osmEle = parseFloat(tg.ele);
                        if (!isFinite(osmEle)) osmEle = null;
                        // Libelle: col non nomme -> "Col <alt> m" ; les autres
                        // exigent un nom (eleInName: altitude deja dans le nom).
                        if (nature === 'col') {
                            if (!nm && osmEle != null) {
                                nm = 'Col ' + Math.round(osmEle) + ' m'; eleInName = true;
                            }
                            if (!nm) return;
                        } else if (!nm) {
                            return;  // sommet / village / eau non nomme: ignore
                        }
                        var d = _vsDist(res.lat, res.lon, lat, lon);
                        if (d < 25 || d > res.radiusM) return;       // hors rayon
                        if (!res.full) {                              // hors secteur
                            var pb = _vsBearing(res.lat, res.lon, lat, lon);
                            var dd = Math.abs(((pb - res.azC + 540) % 360) - 180);
                            if (dd > res.azW / 2) return;
                        }
                        cand.push({ name: String(nm), lat: lat, lon: lon, dist: d,
                                    nature: nature, osmEle: osmEle, eleInName: eleInName });
                    });
                    // Un meme cours d'eau / plan d'eau est souvent decoupe en
                    // plusieurs troncons OSM portant le meme nom -> on ne garde,
                    // par nom, que le point le plus proche: un seul marqueur
                    // (qu'il soit visible ou masque).
                    var bestWater = {};
                    cand.forEach(function(c) {
                        if (c.nature !== 'river' && c.nature !== 'water') return;
                        var key = c.nature + '|' + c.name.toLowerCase();
                        if (!bestWater[key] || c.dist < bestWater[key].dist) {
                            bestWater[key] = c;
                        }
                    });
                    cand = cand.filter(function(c) {
                        if (c.nature !== 'river' && c.nature !== 'water') return true;
                        return bestWater[c.nature + '|' + c.name.toLowerCase()] === c;
                    });
                    cand.sort(function(a, c) { return a.dist - c.dist; });
                    // les cours d'eau, tres nombreux, ne doivent pas evincer sommets, cols et villages :
                    // on ne garde que les 40 plus proches
                    var nbEau = 0;
                    cand = cand.filter(function(c) { return (c.nature !== 'river' && c.nature !== 'water') || (++nbEau <= 40); });
                    cand = cand.slice(0, 150);
                    if (!cand.length) { fin([]); return; }
                    onCand(cand);
        }
        function onCand(cand) {
            // Altimetrie: on reutilise l'altitude OSM quand elle existe (la
            // plupart des sommets/cols) et on n'interroge l'IGN que pour les
            // points qui n'en ont pas -> limite les requetes (risque de 429).
            var needIdx = [], needPts = [];
            cand.forEach(function(p, i) {
                if (p.osmEle == null) { needIdx.push(i); needPts.push([p.lat, p.lon]); }
            });
            var elevP = needPts.length ? _vsFetchElev(needPts) : Promise.resolve([]);
            elevP.then(function(fetched) {
                var pe = cand.map(function(p) { return p.osmEle; });
                needIdx.forEach(function(ci, k) { pe[ci] = fetched[k]; });
                var obsTot = res.obsElev + res.obsH;
                var nR = res.nRays, N = res.N, st = res.stepM;
                var gate = Math.max(res.rayStep || 2, 1.5);
                var out = cand.map(function(p, i) {
                    var pz = pe[i] - _vsCurv(p.dist);
                    var pang = Math.atan2(pz - obsTot, p.dist) * 180 / Math.PI;
                    // visible si le sommet de ce qui est regarde (sol + hauteur choisie) depasse le relief
                    var pangH = Math.atan2(pz + (res.tgtH || 0) - obsTot, p.dist) * 180 / Math.PI;
                    var pbear = _vsBearing(res.lat, res.lon, p.lat, p.lon);
                    var best = null, bd = 999, r;
                    for (r = 0; r < nR; r++) {
                        var diff = Math.abs(((rp[r].bearing - pbear + 540) % 360) - 180);
                        if (diff < bd) { bd = diff; best = rp[r]; }
                    }
                    var ki = Math.min(N - 1, Math.max(0, Math.round(p.dist / st) - 1));
                    var blk = (best && best.maxAng[ki] != null) ? best.maxAng[ki] : -90;
                    return { name: p.name, lat: p.lat, lon: p.lon, dist: p.dist,
                             nature: p.nature, bearing: pbear, ang: pang,
                             elev: (p.eleInName || !isFinite(pe[i])) ? null : Math.round(pe[i]),
                             visible: (bd <= gate) && (pangH >= blk + 0.05) };
                });
                fin(out);
            }).catch(function() { fin([]); });
        }
        // Deux demandes : les points (sommets, cols, villages), legers et indispensables ; puis les
        // lignes et surfaces d'eau, lourdes en zone dense. Si la seconde echoue, on garde les points.
        var cleRep = 'pwaVSrep_' + [s, w, n, e].map(function(v) { return v.toFixed(2); }).join('_');
        // SOURCE PRINCIPALE : l'IGN (BD TOPO, WFS de la Geoplateforme, acces libre), le meme
        // fournisseur que l'altimetrie. Relief nomme (sommets, cretes, cols) et lieux habites
        // (villages et hameaux, importance 1 a 4) ; cours d'eau nommes si le rayon est de 10 km
        // au plus (la couche est lourde). Les objets sont remis a la forme attendue par traite().
        // SECOURS : OpenStreetMap, puis la reserve de l'appareil (osmChaine).
        var WFS = 'https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&outputFormat=application/json'
            + '&BBOX=' + s.toFixed(5) + ',' + w.toFixed(5) + ',' + n.toFixed(5) + ',' + e.toFixed(5) + ',urn:ogc:def:crs:EPSG::4326';
        function wfs(couche, max) {
            var ac = (typeof AbortController === 'function') ? new AbortController() : null;
            var to = setTimeout(function() { try { ac && ac.abort(); } catch(_e) {} }, 25000);
            return fetch(WFS + '&TYPENAMES=' + couche + '&COUNT=' + max, ac ? { signal: ac.signal } : undefined)
                .then(function(r) { return r.ok ? r.json() : null; })
                .then(function(j) { clearTimeout(to); return (j && Array.isArray(j.features)) ? j.features : null; })
                .catch(function() { clearTimeout(to); return null; });
        }
        function centreGeo(g) {
            // point representatif : le point lui-meme, ou la moyenne des sommets du premier contour
            if (!g || !g.coordinates) return null;
            if (g.type === 'Point') return [g.coordinates[1], g.coordinates[0]];
            var c = g.coordinates;
            while (c && c.length && Array.isArray(c[0]) && Array.isArray(c[0][0])) c = c[0];
            if (!c || !c.length) return null;
            var sx = 0, sy = 0;
            c.forEach(function(q) { sx += q[0]; sy += q[1]; });
            return [sy / c.length, sx / c.length];
        }
        function osmChaine() {
        // Les points recus sont gardes sur l'appareil, par zone : si les serveurs ne repondent pas
            // la fois suivante (frequent), on reprend la derniere reception au lieu de n'afficher rien.
            charge(qPoints, 0, function(e1) {
                if (e1) {
                    try { localStorage.setItem(cleRep, JSON.stringify({ t: Date.now(), els: e1 })); } catch(_e) {}
                } else {
                    try {
                        var garde = JSON.parse(localStorage.getItem(cleRep) || 'null');
                        if (garde && Array.isArray(garde.els) && garde.els.length) {
                            e1 = garde.els; res.peaksCache = garde.t;
                            showToast('Serveurs IGN et OpenStreetMap injoignables : sommets, cols et villages repris de la réception du '
                                + new Date(garde.t).toLocaleDateString('fr-FR') + '.', 6000);
                        }
                    } catch(_e2) {}
                }
                if (!e1) {
                    res.peaksErr = true;
                    try { showToast('Sommets, cols et villages indisponibles pour le moment (serveurs IGN et OpenStreetMap injoignables).', 6000); } catch(_e) {}
                    fin([]); return;
                }
                charge(qEaux, 0, function(e2) {
                    try { traite(e1.concat(e2 || [])); } catch(_e) { res.peaksErr = String(_e); fin([]); }
                });
            });
        }
        // les cours d'eau (couche lourde) sont demandes en meme temps mais attendus a part
        // demandes deja parties au debut du calcul (res._pre) ; sinon (vue rouverte) on les lance ici
        var pre = res._pre || null;
        try { res._pre = null; } catch(_e) {}
        var pEau = pre ? pre.eau : ((res.radiusM <= 10000) ? wfs('BDTOPO_V3:cours_d_eau', 600) : Promise.resolve([]));
        Promise.all(pre ? [pre.oro, pre.hab] : [wfs('BDTOPO_V3:detail_orographique', 3000), wfs('BDTOPO_V3:zone_d_habitation', 3000)])
            .then(function(lots) {
                var oro = lots[0], hab = lots[1], eau = [];
                if (!oro && !hab) { osmChaine(); return; }
                var els = [];
                (oro || []).forEach(function(f) {
                    var pr = f.properties || {}, nat = pr.nature, pt = centreGeo(f.geometry);
                    if (!pt || !pr.toponyme) return;
                    var tags = null;
                    if (nat === 'Sommet' || nat === 'Pic' || nat === 'Montagne' || nat === 'Crête') tags = { natural: 'peak', name: pr.toponyme };
                    else if (nat === 'Col') tags = { natural: 'saddle', name: pr.toponyme };
                    else if (nat === 'Vallée' || nat === 'Versant') tags = { natural: 'valley', name: pr.toponyme };
                    else if (nat === 'Grotte') tags = { natural: 'cave_entrance', name: pr.toponyme };
                    else if (nat === 'Rochers' || nat === 'Rocher') tags = { natural: 'rock', name: pr.toponyme };
                    else if (nat === 'Cap') tags = { natural: 'cape', name: pr.toponyme };
                    if (tags) els.push({ type: 'node', lat: pt[0], lon: pt[1], tags: tags });
                });
                (hab || []).forEach(function(f) {
                    var pr = f.properties || {}, pt = centreGeo(f.geometry);
                    if (!pt || !pr.toponyme || pr.nature !== 'Lieu-dit habité') return;
                    var imp = parseInt(pr.importance, 10);
                    if (!(imp >= 1 && imp <= 4)) return;
                    els.push({ type: 'node', lat: pt[0], lon: pt[1], tags: { place: imp <= 2 ? 'village' : 'hamlet', name: pr.toponyme } });
                });
                var nbPts = els.length;
                if (!nbPts) { osmChaine(); return; }
                res.peaksSrc = 'IGN';
                res.peaksEau = (res.radiusM <= 10000) ? 'attente' : 'fait';
                try { localStorage.setItem(cleRep, JSON.stringify({ t: Date.now(), els: els.slice(0, nbPts) })); } catch(_e) {}
                try { traite(els); } catch(_e2) { res.peaksErr = String(_e2); fin([]); }
                // second temps : les cours d'eau, ajoutes quand ils arrivent
                pEau.then(function(eauF) {
                    var els2 = els.slice();
                    (eauF || []).forEach(function(f) {
                        var pr = f.properties || {}, g = f.geometry;
                        if (!pr.toponyme || !g || !g.coordinates) return;
                        var lignes = (g.type === 'LineString') ? [g.coordinates] : (g.type === 'MultiLineString' ? g.coordinates : []);
                        lignes.forEach(function(l) {
                            if (!l || l.length < 2) return;
                            els2.push({ type: 'way', tags: { waterway: 'river', name: pr.toponyme },
                                        geometry: l.map(function(q) { return { lat: q[1], lon: q[0] }; }) });
                        });
                    });
                    if (els2.length === els.length) { suiteEaux(null); return; }
                    // jamais avant la fin du premier passage, qui doit rendre la main a la suite normale
                    var lance = function() { sortie = suiteEaux; try { traite(els2); } catch(_e3) { suiteEaux(null); } };
                    if (premierFait) lance(); else apres = lance;
                });
            });
    }

    // Points Patrimoine (donnees locales de la carte: window.getPatrimoine),
    // dans le rayon/secteur, projetes sur la vue. Altimetrie pour l'angle.
    function _vsFetchPatrimoine(res, done) {
        function fin(arr) { res.patrimoine = arr || []; if (done) done(res.patrimoine); }
        var rp = res.rayProf;
        if (!rp || typeof window.getPatrimoine !== 'function') { fin([]); return; }
        var list;
        try { list = window.getPatrimoine(res.lat, res.lon, res.radiusM) || []; }
        catch (_e) { fin([]); return; }
        var cand = [];
        list.forEach(function(it) {
            if (it.lat == null || it.lon == null) return;
            var d = _vsDist(res.lat, res.lon, it.lat, it.lon);
            if (d < 25 || d > res.radiusM) return;
            if (!res.full) {
                var pb = _vsBearing(res.lat, res.lon, it.lat, it.lon);
                var dd = Math.abs(((pb - res.azC + 540) % 360) - 180);
                if (dd > res.azW / 2) return;
            }
            cand.push({ name: String(it.nom || it.layer_name || 'Patrimoine'),
                        lat: it.lat, lon: it.lon, dist: d,
                        nature: it.layer_name || it.type || 'patrimoine' });
        });
        cand.sort(function(a, c) { return a.dist - c.dist; });
        cand = cand.slice(0, 40);
        if (!cand.length) { fin([]); return; }
        _vsFetchElev(cand.map(function(p) { return [p.lat, p.lon]; }))
            .then(function(pe) {
                var obsTot = res.obsElev + res.obsH;
                var nR = res.nRays, N = res.N, st = res.stepM;
                var gate = Math.max(res.rayStep || 2, 1.5);
                fin(cand.map(function(p, i) {
                    var pz = pe[i] - _vsCurv(p.dist);
                    var pang = Math.atan2(pz - obsTot, p.dist) * 180 / Math.PI;
                    // visible si le sommet de ce qui est regarde (sol + hauteur choisie) depasse le relief
                    var pangH = Math.atan2(pz + (res.tgtH || 0) - obsTot, p.dist) * 180 / Math.PI;
                    var pbear = _vsBearing(res.lat, res.lon, p.lat, p.lon);
                    var best = null, bd = 999, r;
                    for (r = 0; r < nR; r++) {
                        var diff = Math.abs(((rp[r].bearing - pbear + 540) % 360) - 180);
                        if (diff < bd) { bd = diff; best = rp[r]; }
                    }
                    var ki = Math.min(N - 1, Math.max(0, Math.round(p.dist / st) - 1));
                    var blk = (best && best.maxAng[ki] != null) ? best.maxAng[ki] : -90;
                    return { name: p.name, lat: p.lat, lon: p.lon, dist: p.dist,
                             nature: p.nature, bearing: pbear, ang: pang,
                             elev: Math.round(pe[i]),
                             visible: (bd <= gate) && (pangH >= blk + 0.05) };
                }));
            }).catch(function() { fin([]); });
    }

    function _vsStart() {
        if ((typeof isAppOffline === 'function') && isAppOffline()) {
            showToast('Champ de visibilite: connexion requise (altimetrie IGN).', 5000);
            return;
        }
        var map = findLeafletMap();
        if (!map) { showToast('Carte non detectee.', 4000); return; }
        // Choix de l'origine: un point sur la carte OU la position GPS.
        // C'est important pour l'AR caméra: si l'utilisateur compte aller
        // sur le terrain, lancer depuis le GPS rend la projection AR exacte
        // a l'endroit ou il se trouve (sinon parallaxe).
        var m = document.createElement('div');
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:100065;'
            + 'display:flex;align-items:center;justify-content:center;padding:16px;'
            + 'font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        // memes styles que les fenetres Position et Hors-ligne (_FEN) : deux boutons au meme gabarit,
        // sans fond orange ni vert, sans texte d'explication (retires a la demande, 2026-12-05)
        m.innerHTML = '<div style="' + _FEN.boite + 'max-width:380px;">'
            + '<h2 style="' + _FEN.titre + 'margin:0 0 14px;">Origine du champ de visibilité</h2>'
            + '<button id="pwaVSorigMap" style="' + _FEN.bouton + 'margin-bottom:8px;">'
            + 'Choisir un point sur la carte</button>'
            + '<button id="pwaVSorigGps" style="' + _FEN.bouton + 'margin-bottom:12px;">'
            + 'Depuis ma position GPS</button>'
            + '<div style="display:flex;justify-content:flex-end;">'
            + '<button id="pwaVSorigX" style="' + _FEN.bouton + 'width:auto;display:inline-block;padding:8px 14px;">'
            + 'Annuler</button></div></div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }
        m.onclick = function(e) { if (e.target === m) m.remove(); };
        m.querySelector('#pwaVSorigX').onclick = function() { m.remove(); };
        m.querySelector('#pwaVSorigMap').onclick = function() {
            m.remove();
            showToast('Toucher un point sur la carte pour le champ de visibilite.', 5000);
            // Le toucher est pris sur le conteneur de la carte, avant Leaflet : un toucher sur un
            // marqueur ou un element (qui n'emet pas de clic de carte) compte aussi, et n'ouvre pas sa bulle.
            // Un deplacement de la carte ou un toucher sur un bouton de la carte ne compte pas.
            var cont = map.getContainer();
            var pris = function(e) {
                if (e.target && e.target.closest && e.target.closest('.leaflet-control')) return;
                if (map.dragging && map.dragging.moved && map.dragging.moved()) return;
                var ll = null;
                try { ll = map.mouseEventToLatLng(e); } catch(_e) { ll = null; }
                if (!ll) return;
                cont.removeEventListener('click', pris, true);
                e.stopPropagation(); e.preventDefault();
                _vsParamsModal(ll.lat, ll.lng);
            };
            cont.addEventListener('click', pris, true);
        };
        m.querySelector('#pwaVSorigGps').onclick = function() {
            m.remove();
            if (!navigator.geolocation) {
                showToast('Geolocalisation indisponible sur cet appareil.', 5000);
                return;
            }
            showToast('Acquisition de la position GPS…', 3000);
            navigator.geolocation.getCurrentPosition(function(pos) {
                var c = pos.coords;
                if (c.accuracy != null && c.accuracy > 100) {
                    showToast('Position imprecise (±' + Math.round(c.accuracy)
                        + ' m). Sortir a ciel degage pour mieux.', 5000);
                }
                // Marqueur pour que _vsResultModal ouvre directement la
                // vue Camera apres calcul (cf. res.autoCam).
                window._vsAutoCam = true;
                _vsParamsModal(c.latitude, c.longitude);
            }, function(err) {
                showToast(err && err.code === 1
                    ? 'Geolocalisation refusee. Autoriser l\'acces a la position.'
                    : 'Position introuvable. Se placer a ciel degage et reessayer.', 6000);
            }, { enableHighAccuracy: true, timeout: 30000, maximumAge: 0 });
        };
    }

    function _vsParamsModal(lat, lon) {
        var m = document.createElement('div');
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:100065;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        m.innerHTML =
            '<div style="background:#fbfbfa;border-radius:10px;max-width:380px;width:100%;padding:18px 20px;">' +
            '<h2 style="margin:0 0 12px;font-size:16px;color:#262330;">Champ de visibilite</h2>' +
            '<label style="display:block;font-size:12px;color:#262330;margin-bottom:10px;">' +
            'Rayon: <span id="pwaVSrv">2.0</span> km<br>' +
            '<input type="range" id="pwaVSr" min="0.5" max="60" step="0.5" value="2" style="width:100%;"></label>' +
            '<label style="display:block;font-size:12px;color:#262330;margin-bottom:10px;">' +
            'Hauteur observateur (m)<br>' +
            '<input type="number" id="pwaVSh" value="1.7" min="0" max="80" step="0.1" style="width:100%;padding:7px;border:1px solid #aeb4b2;border-radius:6px;box-sizing:border-box;"></label>' +
            '<label style="display:block;font-size:12px;color:#262330;margin-bottom:10px;">' +
            'Hauteur de ce qui est regardé (m, 0 = le sol)<br>' +
            '<input type="number" id="pwaVSth" value="0" min="0" max="80" step="0.1" style="width:100%;padding:7px;border:1px solid #aeb4b2;border-radius:6px;box-sizing:border-box;"></label>' +
            '<label style="display:block;font-size:12px;color:#262330;margin-bottom:8px;">' +
            'Ouverture<br>' +
            '<select id="pwaVSw" style="width:100%;padding:7px;border:1px solid #aeb4b2;border-radius:6px;">' +
            '<option value="360" selected>Tout autour (360 deg)</option>' +
            '<option value="180">Secteur 180 deg</option>' +
            '<option value="120">Secteur 120 deg</option>' +
            '<option value="90">Secteur 90 deg</option>' +
            '<option value="60">Secteur 60 deg</option>' +
            '<option value="45">Secteur 45 deg</option>' +
            '</select></label>' +
            '<label id="pwaVSazL" style="display:none;font-size:12px;color:#262330;margin-bottom:12px;">' +
            'Azimut central (deg, 0=N, 90=E) : <span id="pwaVSazv">0</span><br>' +
            '<input type="range" id="pwaVSaz" min="0" max="350" step="10" value="0" style="width:100%;"></label>' +
            '<div style="font-size:12px;color:#262330;margin-bottom:12px;">' +
            'Points a projeter sur la vue<br>' +
            '<label style="display:inline-flex;align-items:center;gap:5px;margin:5px 14px 0 0;cursor:pointer;">' +
            '<input type="checkbox" id="pwaVStpPerso"> Points perso</label>' +
            '<label style="display:inline-flex;align-items:center;gap:5px;margin-top:5px;cursor:pointer;">' +
            '<input type="checkbox" id="pwaVStpTopo"> Toponymes</label></div>' +
            '<label style="display:block;font-size:12px;color:#262330;margin-bottom:10px;">' +
            'Grain du rendu (taille des mailles)<br>' +
            '<select id="pwaVSgrain" style="width:100%;padding:7px;border:1px solid #aeb4b2;border-radius:6px;">' +
            '<option value="15">Tres fin (~15 m)</option>' +
            '<option value="25">Fin (~25 m)</option>' +
            '<option value="40">Moyen (~40 m)</option>' +
            '<option value="70">Gros (~70 m, zones)</option>' +
            '<option value="110">Tres gros (~110 m, zones)</option>' +
            '</select></label>' +
            '<label style="display:none;">' +
            'Style du rendu<br>' +
            '<select id="pwaVSstyle" style="width:100%;padding:7px;border:1px solid #aeb4b2;border-radius:6px;">' +
            '<option value="points">Points (semis)</option>' +
            '<option value="zones">Zones (aplat plein)</option>' +
            '</select></label>' +
            '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
            '<button id="pwaVSx" style="background:#fff;color:#262330;border:1px solid #aeb4b2;padding:8px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Annuler</button>' +
            '<button id="pwaVSgo" style="background:#262330;color:#fff;border:1px solid #262330;padding:8px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Lancer</button>' +
            '</div></div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }
        var rg = m.querySelector('#pwaVSr');
        rg.oninput = function() { m.querySelector('#pwaVSrv').textContent = parseFloat(rg.value).toFixed(1); };
        var wsel = m.querySelector('#pwaVSw');
        var azL = m.querySelector('#pwaVSazL');
        wsel.onchange = function() { azL.style.display = (wsel.value === '360') ? 'none' : 'block'; };
        var az = m.querySelector('#pwaVSaz');
        az.oninput = function() { m.querySelector('#pwaVSazv').textContent = az.value; };
        var ckP = m.querySelector('#pwaVStpPerso'), ckT = m.querySelector('#pwaVStpTopo');
        var grSel = m.querySelector('#pwaVSgrain');
        var stSel = m.querySelector('#pwaVSstyle');
        try {
            ckP.checked = (localStorage.getItem('pwaVSshowPerso') !== '0');  // defaut: actif
            ckT.checked = (localStorage.getItem('pwaVSshowTopo') === '1');   // defaut: inactif
            grSel.value = localStorage.getItem('pwaVSgrain') || '40';        // defaut: Moyen (vue 14:01)
            stSel.value = localStorage.getItem('pwaVSstyle') || 'points';    // defaut: Points (= rendu d'origine)
            m.querySelector('#pwaVSth').value = localStorage.getItem('pwaVStgtH') || '0';
        } catch(_e) { ckP.checked = true; ckT.checked = false; grSel.value = '40'; stSel.value = 'points'; }
        m.querySelector('#pwaVSx').onclick = function() { m.remove(); };
        m.onclick = function(e) { if (e.target === m) m.remove(); };
        m.querySelector('#pwaVSgo').onclick = function() {
            var rkm = parseFloat(rg.value) || 2;
            var oh = parseFloat(String(m.querySelector('#pwaVSh').value).replace(',', '.')) || 1.7;
            var th = Math.max(0, parseFloat(String(m.querySelector('#pwaVSth').value).replace(',', '.')) || 0);
            var aw = parseInt(wsel.value, 10) || 360;
            var ac = parseInt(az.value, 10) || 0;
            var sP = !!ckP.checked, sT = !!ckT.checked;
            var grainM = parseInt(grSel.value, 10) || 40;
            var styleZones = (stSel.value === 'zones');
            try {
                localStorage.setItem('pwaVSshowPerso', sP ? '1' : '0');
                localStorage.setItem('pwaVSshowTopo', sT ? '1' : '0');
                localStorage.setItem('pwaVSgrain', String(grainM));
                localStorage.setItem('pwaVSstyle', styleZones ? 'zones' : 'points');
                localStorage.setItem('pwaVStgtH', String(th));
            } catch(_e) {}
            m.remove();
            _vsCompute({ lat: lat, lon: lon, radiusM: rkm * 1000, obsH: oh, tgtH: th,
                         azC: ac, azW: aw, showPerso: sP, showTopo: sT,
                         grainM: grainM, styleZones: styleZones });
        };
    }

    // La vue camera ne s'ouvre pas tant que les reperes (sommets, cols, villages) et le patrimoine
    // ne sont pas revenus (demande du 2026-12-06) : sinon elle s'ouvre vide. Garde-fou : 45 s.
    // Reperes IGN demandes DES LE DEBUT du calcul, en meme temps que l'altimetrie (2026-12-06) :
    // ils sont ainsi deja arrives, ou presque, quand le relief est pret. Meme emprise que la vue.
    function _vsPreReperes(lat, lon, radiusM) {
        try {
            var c0 = _vsDest(lat, lon, radiusM, 0)[0], c180 = _vsDest(lat, lon, radiusM, 180)[0];
            var cE = _vsDest(lat, lon, radiusM, 90)[1], cW = _vsDest(lat, lon, radiusM, 270)[1];
            var n = Math.max(c0, c180), s = Math.min(c0, c180), e = Math.max(cE, cW), w = Math.min(cE, cW);
            var base = 'https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&outputFormat=application/json'
                + '&BBOX=' + s.toFixed(5) + ',' + w.toFixed(5) + ',' + n.toFixed(5) + ',' + e.toFixed(5) + ',urn:ogc:def:crs:EPSG::4326';
            var dem = function(couche, max) {
                var ac = (typeof AbortController === 'function') ? new AbortController() : null;
                var to = setTimeout(function() { try { ac && ac.abort(); } catch(_e) {} }, 25000);
                return fetch(base + '&TYPENAMES=' + couche + '&COUNT=' + max, ac ? { signal: ac.signal } : undefined)
                    .then(function(r) { return r.ok ? r.json() : null; })
                    .then(function(j) { clearTimeout(to); return (j && Array.isArray(j.features)) ? j.features : null; })
                    .catch(function() { clearTimeout(to); return null; });
            };
            return { oro: dem('BDTOPO_V3:detail_orographique', 3000), hab: dem('BDTOPO_V3:zone_d_habitation', 3000),
                     eau: (radiusM <= 10000) ? dem('BDTOPO_V3:cours_d_eau', 600) : Promise.resolve([]) };
        } catch(_e2) { return null; }
    }
    function _vsQuandPrets(res, suite) {
        if (!res || !res._enCours) { suite(); return; }
        var t0 = Date.now();
        _vsProgShow('Réception des repères…');
        var iv = setInterval(function() {
            if (res._enCours && Date.now() - t0 < 45000) return;
            clearInterval(iv); _vsProgHide();
            suite();
        }, 250);
    }
    function _vsCompute(P) {
        var lat = P.lat, lon = P.lon, radiusM = P.radiusM, obsH = P.obsH;
        var tgtH = Math.max(0, P.tgtH || 0);   // hauteur de ce qui est regarde (0 = le sol)
        var full = (P.azW >= 360);
        var az0 = full ? 0 : (P.azC - P.azW / 2);
        // Allocation ISOTROPE du budget: on equilibre rayons (angulaire) ET
        // anneaux (radial) pour un meme espacement au sol. Avant, 180 rayons
        // fixes -> a 60 km, 2 km entre rayons = rendu tres grossier malgre un
        // pas radial fin. Le POST gros lots rend ~45000 echantillons abordable.
        // Le grain reste un PLANCHER : grain fin = la finesse permise par le
        // budget ; grain gros = mailles forcees plus grandes (zones, rapide).
        var BUDGET = 45000;
        var azSpan = full ? 360 : P.azW;
        var azRad = azSpan * Math.PI / 180;
        var sBud = Math.sqrt(azRad * radiusM * radiusM / BUDGET);  // espacement isotrope (m)
        var grainFloor = (P.grainM ? Math.max(8, P.grainM)
                                   : Math.min(40, Math.max(10, radiusM / 150)));
        var stepM = Math.max(grainFloor, sBud, 10);
        var N = Math.max(8, Math.round(radiusM / stepM));
        // Nombre de rayons pour que l'arc au bord ~ stepM (grille isotrope).
        var nRays = full
            ? Math.max(24, Math.round(2 * Math.PI * radiusM / stepM))
            : Math.max(3, Math.round(azRad * radiusM / stepM) + 1);
        var rayStep = full ? (360 / nRays) : (P.azW / (nRays - 1));
        // Garde-fou dur (arrondis / grain) : ne pas exceder le budget.
        if (nRays * N > BUDGET * 1.25) {
            N = Math.max(8, Math.floor(BUDGET * 1.25 / nRays));
            stepM = radiusM / N;
        }
        var map = findLeafletMap();
        if (!map) return;
        var targets = _vsCollectTargets(map, lat, lon, radiusM,
            P.showPerso !== false, P.showTopo === true);

        // pts: [observateur] + targets + samples (ray-major)
        var pts = [[lat, lon]];
        targets.forEach(function(t) { pts.push([t.lat, t.lon]); });
        var bearings = [];
        var r, k;
        for (r = 0; r < nRays; r++) {
            var ang = (az0 + r * rayStep + 360) % 360;
            bearings.push(ang);
            for (k = 1; k <= N; k++) pts.push(_vsDest(lat, lon, stepM * k, ang));
        }
        // Horizon AU-DELA du rayon : quelques rayons prolonges, pour la seule ligne d'horizon
        // (les cretes lointaines que le rayon choisi laisserait hors de la vue).
        var farN = 0, farM = 0, farStep = 0, farBase = pts.length, farBear = [];
        if (radiusM < 30000) {
            farN = Math.min(nRays, full ? 180 : Math.max(8, Math.round(P.azW / 2)));
            farM = 24;
            var farMax = Math.min(60000, Math.max(3 * radiusM, radiusM + 8000));
            farStep = (farMax - radiusM) / farM;
            for (r = 0; r < farN; r++) {
                var fb = (az0 + (full ? r * 360 / farN : r * P.azW / (farN - 1)) + 360) % 360;
                farBear.push(fb);
                for (k = 1; k <= farM; k++) pts.push(_vsDest(lat, lon, radiusM + farStep * k, fb));
            }
        }
        // RELIEF PROCHE (2026-12-06) : la grille reguliere n'a que quelques points dans les premieres
        // centaines de metres, la ou l'angle de vue change le plus vite ; d'ou des marches d'escalier
        // dans le panorama et des masques approximatifs. On ajoute, sur chaque rayon, des points
        // serres pres de l'observateur. Ils affinent ce qui masque et le dessin du relief proche,
        // sans changer la grille (donc ni le rendu sur la carte ni les vues enregistrees).
        // au plus 30 % de points en plus ; ils couvrent a peu pres les cinq premiers anneaux
        var presN = (stepM > 12) ? Math.max(0, Math.min(20, Math.round(0.3 * N), Math.floor(14000 / nRays))) : 0;
        var presStep = presN ? Math.max(8, 5 * stepM / presN) : 0;
        var presBase = pts.length;
        for (r = 0; r < nRays && presN; r++) {
            for (k = 1; k <= presN; k++) pts.push(_vsDest(lat, lon, presStep * k, bearings[r]));
        }
        _vsProgShow('Altimetrie 0 / ' + pts.length + '...');
        // L'altitude du point d'observation est demandee d'abord, seule : sans elle (mer, hors
        // couverture IGN) le calcul n'a pas de sens, et on evite des dizaines de requetes inutiles.
        var preRep = _vsPreReperes(lat, lon, radiusM);
        _vsFetchElev([[lat, lon]]).then(function(e0) {
            if (e0._manq && e0._manq.length) {
                _vsProgHide();
                showToast('Altitude indisponible au point choisi (mer ou hors couverture IGN) : calcul impossible.', 7000);
                var st = new Error('stop'); st.__stop = true; throw st;
            }
            return _vsFetchElev(pts, function(done, tot) {
                _vsProgSet(done < tot
                    ? ('Altimetrie ' + done + ' / ' + tot + '...')
                    : 'Analyse du relief...');
            });
        }).then(function(elev) {
            _vsProgSet('Analyse du relief...');
            // Altitudes que l'IGN n'a pas fournies (mer, hors couverture) : comptees a 0 m.
            // Sans altitude au point d'observation, le calcul n'a pas de sens : on s'arrete.
            var manq = elev._manq || [];
            var manqSet = {};
            manq.forEach(function(mi) { manqSet[mi] = 1; });
            if (manq.indexOf(0) !== -1) {
                _vsProgHide();
                showToast('Altitude indisponible au point choisi (mer ou hors couverture IGN) : calcul impossible.', 7000);
                return;
            }
            var obsTot = elev[0] + obsH;
            var T = targets.length;
            var sBase = 1 + T;
            // Visibilite par echantillon + skyline par rayon (pour panorama)
            var visPts = [];                 // {lat,lon,d} visibles (planimetrique)
            var rayProf = [];                // par rayon: {bearing, sky, maxAng[], vis[], bandMax[]}
            // Tranches de distance (pour la superposition des reliefs sur la
            // vue tangentielle: couches peintes arriere->avant + estompage).
            // Bandes proches plus fines (perception de profondeur).
            var BANDS = [0.05, 0.12, 0.25, 0.45, 0.70, 1.0].map(function(f) {
                return f * radiusM;
            });
            var NB = BANDS.length;
            var idx = sBase;
            for (r = 0; r < nRays; r++) {
                var maxSlope = -Infinity, sky = { ang: -90, d: 0 };
                var maxAngAt = [];           // angle visible cumule (pour cible)
                var visArr = [];             // visibilite par echantillon (grille)
                var bandMax = [];            // angle max visible par tranche de distance
                var angArr = [], merArr = [], aMer = false;   // angle du sol et mer, par echantillon (dessin du relief)
                var jp = 1, presD = [], presA = [], presV = [], presM = [];   // points fins du relief proche
                for (var bb = 0; bb < NB; bb++) bandMax.push(-90);
                for (k = 1; k <= N; k++) {
                    var d = stepM * k;
                    // d'abord les points fins situes avant cet echantillon : ils masquent ce qui suit
                    while (jp <= presN && presStep * jp < d - 0.5) {
                        var fi2 = presBase + r * presN + (jp - 1), fdp = presStep * jp;
                        var fmer = (manqSet[fi2] === 1) || (elev[fi2] <= 0.3);
                        var fz = elev[fi2] - _vsCurv(fdp);
                        var fsl = (fz - obsTot) / fdp;
                        var fvis = (fsl >= maxSlope);
                        var fa = Math.atan2(fz - obsTot, fdp) * 180 / Math.PI;
                        presD.push(Math.round(fdp * 10) / 10); presA.push(Math.round(fa * 100) / 100);
                        presV.push(fvis ? 1 : 0); presM.push(fmer ? 1 : 0);
                        if (fvis) {
                            if (fa > sky.ang) sky = { ang: fa, d: fdp };
                            var fbi = 0;
                            while (fbi < NB - 1 && fdp > BANDS[fbi]) fbi++;
                            if (fa > bandMax[fbi]) bandMax[fbi] = fa;
                        }
                        if (fsl > maxSlope) maxSlope = fsl;
                        jp++;
                    }
                    var estMer = (manqSet[idx] === 1) || (elev[idx] <= 0.3);
                    merArr.push(estMer ? 1 : 0); if (estMer) aMer = true;
                    var z = elev[idx++] - _vsCurv(d);
                    angArr.push(Math.round(Math.atan2(z - obsTot, d) * 18000 / Math.PI) / 100);
                    var slope = (z - obsTot) / d;
                    // visible si le SOMMET de ce qui est regarde (sol + tgtH) depasse le relief
                    // deja rencontre ; le relief qui masque reste, lui, le sol nu
                    var isVis = ((z + tgtH - obsTot) / d >= maxSlope);
                    visArr.push(isVis);
                    if (isVis) {
                        var pos = _vsDest(lat, lon, d, bearings[r]);
                        visPts.push({ lat: pos[0], lon: pos[1], d: d });
                        var ang = Math.atan2(z - obsTot, d) * 180 / Math.PI;
                        if (ang > sky.ang) sky = { ang: ang, d: d };
                        var bi = 0;
                        while (bi < NB - 1 && d > BANDS[bi]) bi++;
                        if (ang > bandMax[bi]) bandMax[bi] = ang;
                    }
                    if (slope > maxSlope) maxSlope = slope;
                    maxAngAt.push(Math.atan(maxSlope) * 180 / Math.PI);
                }
                rayProf.push({ bearing: bearings[r], sky: sky, maxAng: maxAngAt,
                               vis: visArr, bandMax: bandMax, ang: angArr, mer: aMer ? merArr : null,
                               pres: presD.length ? { d: presD, a: presA, v: presV, m: presM } : null });
            }
            // Horizon au-dela du rayon : pour chaque rayon prolonge, l'angle le plus haut qui depasse
            // tout le relief du rayon calcule dans cette direction (sinon rien).
            var farSky = [];
            for (r = 0; r < farN; r++) {
                var nb = null, nbd = 999;
                for (var r2 = 0; r2 < nRays; r2++) {
                    var df = Math.abs(((bearings[r2] - farBear[r] + 540) % 360) - 180);
                    if (df < nbd) { nbd = df; nb = rayProf[r2]; }
                }
                var bloc = nb ? nb.maxAng[nb.maxAng.length - 1] : -90, fa = -90, fd = 0;
                for (k = 1; k <= farM; k++) {
                    var fdd = radiusM + farStep * k;
                    var fi = farBase + r * farM + (k - 1);
                    if (manqSet[fi] === 1) continue;
                    var fang = Math.atan2(elev[fi] - _vsCurv(fdd) - obsTot, fdd) * 180 / Math.PI;
                    if (fang > fa) { fa = fang; fd = fdd; }
                }
                farSky.push({ bearing: farBear[r], ang: (fa > bloc + 0.03) ? Math.round(fa * 100) / 100 : -90, d: Math.round(fd) });
            }
            // Cibles: bearing/dist/elev + visible ? (via le rayon le plus proche)
            var tgt = [];
            for (var ti = 0; ti < T; ti++) {
                var tt = targets[ti];
                var tz = elev[1 + ti] - _vsCurv(tt.dist);
                var tang = Math.atan2(tz - obsTot, tt.dist) * 180 / Math.PI;
                var tbear = _vsBearing(lat, lon, tt.lat, tt.lon);
                // rayon le plus proche en azimut
                var best = null, bd = 999;
                for (r = 0; r < nRays; r++) {
                    var diff = Math.abs(((bearings[r] - tbear + 540) % 360) - 180);
                    if (diff < bd) { bd = diff; best = rayProf[r]; }
                }
                var ki = Math.min(N - 1, Math.max(0, Math.round(tt.dist / stepM) - 1));
                var blockAng = (best && best.maxAng[ki] != null) ? best.maxAng[ki] : -90;
                // STRICT: rayon vraiment proche (<= 1 pas angulaire) ET cible
                // qui depasse nettement le relief bloquant (marge +0.05 deg,
                // plus de tolerance negative qui laissait passer du masque).
                var tangH = Math.atan2(tz + tgtH - obsTot, tt.dist) * 180 / Math.PI;
                var vis = (bd <= Math.max(rayStep, 1.5)) && (tangH >= blockAng + 0.05);
                tgt.push({ name: tt.name, lat: tt.lat, lon: tt.lon, dist: tt.dist,
                           bearing: tbear, ang: tang, visible: vis });
            }
            var res = {
                id: 'vs-' + Date.now(),
                name: 'Vue ' + new Date().toLocaleDateString('fr-FR') + ' '
                    + new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
                lat: lat, lon: lon, obsH: obsH, tgtH: tgtH, altManq: manq.length, nbPts: elev.length, obsElev: Math.round(elev[0]),
                radiusM: radiusM, azC: P.azC, azW: P.azW, full: full,
                stepM: stepM, N: N, nRays: nRays, rayStep: rayStep,
                styleZones: !!P.styleZones, bandOut: BANDS, farSky: farSky, _pre: preRep,
                date: Date.now(), visPts: visPts, rayProf: rayProf, targets: tgt
            };
            _vsRenderPlani(res);
            _vsLast = res;
            try { window._vsLast = res; } catch(_e) {}  // inspection / diagnostic
            res.panoramaURL = _vsBuildPanorama(res);  // dataURL
            res.perspectiveURL = _vsBuildPanoramaPerspective(res);  // dataURL
            _vsProgHide();
            showToast(manq.length > elev.length * 0.02
                ? ('Champ de visibilité calculé. ' + manq.length + ' points sur ' + elev.length + ' sans altitude IGN (mer ou hors couverture), comptés à 0 m.')
                : 'Champ de visibilité calculé.', manq.length > elev.length * 0.02 ? 8000 : 4000);
            _vsResultModal(res);
            // Lancement depuis position GPS: on enchaine direct sur la
            // Camera AR pour eviter a l'utilisateur de naviguer + on ouvre
            // le modal de calibrage automatiquement (Soleil/Marche/Repere).
            if (window._vsAutoCam) {
                window._vsAutoCam = false;
                res._ouvrirCam = true;   // la camera s'ouvrira a la fin de la reception (voir plus bas)
            }
            res._enCours = true;
            if (typeof res._setInfo === 'function') res._setInfo();
            // Enrichissement asynchrone: sommets nommes (OSM) puis Patrimoine
            // (sequentiel pour ne pas cumuler deux series d'altimetrie).
            _vsFetchPeaks(res, function(pk) {
                if (pk && pk.length && _vsLayer) {
                    pk.forEach(function(p) {
                        L.circleMarker([p.lat, p.lon], {
                            radius: 4, weight: 2, color: '#fff',
                            fillColor: _vsPeakDotCol(p), fillOpacity: 1
                        }).bindPopup(_vsPeakGlyph(p.nature) + ' ' + escapeHtml(p.name)
                            + (p.elev ? '<br>' + p.elev + ' m' : '')
                            + '<br>' + (p.visible ? 'VISIBLE' : 'masque')
                            + ' · ' + Math.round(p.dist) + ' m').addTo(_vsLayer);
                    });
                }
                // Vue camera ouverte tot (auto-cam) : injecte les sommets
                // des leur arrivee, sans attendre le patrimoine.
                if (typeof res._setCamItems === 'function') res._setCamItems();
                if (pk && pk.length) {
                    try { res.panoramaURL = _vsBuildPanorama(res); res.perspectiveURL = _vsBuildPanoramaPerspective(res); } catch(_e) {}
                }
                if (typeof res._setPano === 'function') res._setPano();
                _vsFetchPatrimoine(res, function(pa) {
                    res._enCours = false;
                    if (typeof res._setInfo === 'function') res._setInfo();
                    if (res._ouvrirCam) {
                        res._ouvrirCam = false;
                        setTimeout(function() {
                            _vsCameraView(res);
                            setTimeout(function() {
                                var cal = document.getElementById('pwaCamCal');
                                if (cal) cal.click();
                            }, 600);
                        }, 200);
                    }
                    if (pa && pa.length && _vsLayer) {
                        pa.forEach(function(p) {
                            L.marker([p.lat, p.lon], {
                                icon: _vsDiamondIcon(p.visible ? '#e8458f' : '#cf8fb5')
                            }).bindPopup('◆ ' + escapeHtml(p.name)
                                + (p.nature ? '<br>' + escapeHtml(p.nature) : '')
                                + '<br>' + (p.visible ? 'VISIBLE' : 'masque')
                                + ' · ' + Math.round(p.dist) + ' m').addTo(_vsLayer);
                        });
                    }
                    if ((pk && pk.length) || (pa && pa.length)) {
                        res.panoramaURL = _vsBuildPanorama(res);
                        res.perspectiveURL = _vsBuildPanoramaPerspective(res);
                        if (typeof res._setPano === 'function') res._setPano();
                        if (typeof res._setCamItems === 'function') res._setCamItems();
                    }
                    var msg = [];
                    if (pk && pk.length) msg.push(pk.length + ' repère(s) (sommets, cols, villages, vallées, grottes, rochers, eaux)');
                    if (pa && pa.length) msg.push(pa.length + ' patrimoine');
                    if (msg.length) showToast(msg.join(' · ') + ' ajoutes a la vue.', 4500);
                });
            });
        }).catch(function(err) {
            if (err && err.__stop) return;
            _vsProgHide();
            showToast('Echec du calcul: ' + (err && err.message ? err.message: 'erreur reseau'), 6000);
        });
    }

    // Rendu planimetrique: raster canvas (style Pixscape) en imageOverlay
    function _vsRenderPlani(res) {
        var map = findLeafletMap();
        if (!map) return;
        if (_vsLayer) { try { map.removeLayer(_vsLayer); } catch(_e) {} }
        _vsLayer = L.layerGroup().addTo(map);
        var R = res.radiusM;
        var c0 = _vsDest(res.lat, res.lon, R, 0)[0];      // nord lat
        var c180 = _vsDest(res.lat, res.lon, R, 180)[0];  // sud lat
        var cE = _vsDest(res.lat, res.lon, R, 90)[1];     // est lon
        var cW = _vsDest(res.lat, res.lon, R, 270)[1];    // ouest lon
        var north = Math.max(c0, c180), south = Math.min(c0, c180);
        var east = Math.max(cE, cW), west = Math.min(cE, cW);
        // RENDU D'ORIGINE (commit 73e0f5b, le "premier rendu") : semis de
        // carres, 1 par point reellement visible (res.visPts), colore par
        // distance (proche=vert -> loin=bleu, alpha 0.45). C'EST l'effet
        // "pointille/onde". Style Points = carre fixe ~5 px (fidele a
        // l'origine, a tout rayon) ; Style Zones = carre elargi -> aplat.
        // RENDU (choisi sur planche le 2026-12-05) : dans le rayon calcule, ce qui n'est PAS vu est
        // assombri ; ce qui est vu reste clair et prend une teinte selon la distance (vert proche,
        // bleu loin). Chaque echantillon visible est dessine a sa vraie maille (portion d'anneau
        // entre deux rayons), d'ou des surfaces continues et non un semis. Pas de cercle (retire a la demande).
        // Les vues enregistrees avant cette date gardent leur image d'origine (semis).
        var W = 1400, H = Math.round(W * (north - south) / (east - west)) || W;
        var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
        var ctx = cv.getContext('2d');
        function px(la, lo) {
            return [(lo - west) / (east - west) * W, (north - la) / (north - south) * H];
        }
        var hs = (res.stepM || 40) / 2 * 1.08, ha = (res.rayStep || 1) / 2 * 1.08;
        function maille(c, b, d) {
            var q = [_vsDest(res.lat, res.lon, Math.max(0, d - hs), b - ha), _vsDest(res.lat, res.lon, d + hs, b - ha),
                     _vsDest(res.lat, res.lon, d + hs, b + ha), _vsDest(res.lat, res.lon, Math.max(0, d - hs), b + ha)];
            c.beginPath();
            for (var qi = 0; qi < 4; qi++) { var qq = px(q[qi][0], q[qi][1]); if (qi) c.lineTo(qq[0], qq[1]); else c.moveTo(qq[0], qq[1]); }
            c.closePath(); c.fill();
        }
        function vues(c, couleur) {
            (res.rayProf || []).forEach(function(rp) {
                for (var vk = 0; vk < rp.vis.length; vk++) {
                    if (!rp.vis[vk]) continue;
                    var vd = (res.stepM || 40) * (vk + 1);
                    c.fillStyle = couleur ? couleur(Math.min(1, vd / R)) : '#000';
                    maille(c, rp.bearing, vd);
                }
            });
        }
        // contour de la zone calculee : le disque, ou le secteur demande
        function zone(c) {
            var a0 = res.full ? 0 : (res.azC - res.azW / 2), aw = res.full ? 360 : res.azW, zi, zq;
            c.beginPath();
            if (!res.full) { zq = px(res.lat, res.lon); c.moveTo(zq[0], zq[1]); }
            for (zi = 0; zi <= 180; zi++) {
                var zd = _vsDest(res.lat, res.lon, R, a0 + aw * zi / 180); zq = px(zd[0], zd[1]);
                if (zi || !res.full) c.lineTo(zq[0], zq[1]); else c.moveTo(zq[0], zq[1]);
            }
            c.closePath();
        }
        // plus d'assombrissement hors du champ (retire a la demande) : seules les zones vues sont teintees
        var cv2 = document.createElement('canvas'); cv2.width = W; cv2.height = H;
        vues(cv2.getContext('2d'), function(f) {
            return 'rgb(' + Math.round(40 + 60 * f) + ',' + Math.round(180 - 90 * f) + ',' + Math.round(70 + 150 * f) + ')';
        });
        ctx.globalAlpha = 0.55; ctx.drawImage(cv2, 0, 0); ctx.globalAlpha = 1;
        var url = cv.toDataURL('image/png');
        res.planiURL = url; res.bounds = [[south, west], [north, east]];
        res.planiOp = 1;   // transparences deja dans l'image (les anciennes vues, sans ce champ, restent a 0.85 pixelise)
        L.imageOverlay(url, res.bounds, { opacity: 1, interactive: false,
            className: 'pwa-vs-overlay2' }).addTo(_vsLayer);
        L.circleMarker([res.lat, res.lon], {
            radius: 6, color: '#fff', weight: 2, fillColor: '#1e8449', fillOpacity: 1
        }).bindPopup('Observation<br>sol ~' + res.obsElev + ' m (+' + res.obsH + ' m)'
            + (res.tgtH ? '<br>cible haute de ' + res.tgtH + ' m' : '')).addTo(_vsLayer);
        res.targets.forEach(function(t) {
            L.circleMarker([t.lat, t.lon], {
                radius: 5, weight: 2, color: '#fff',
                fillColor: t.visible ? '#1e8449' : '#7f8c8d', fillOpacity: 1
            }).bindPopup((t.name || 'Point') + '<br>' + (t.visible ? 'VISIBLE' : 'masque')
                + ' · ' + Math.round(t.dist) + ' m').addTo(_vsLayer);
        });
        try { map.fitBounds(res.bounds, { padding: [20, 20] }); } catch(_e) {}
    }

    // DESSIN DU RELIEF (2026-12-05), commun aux deux vues. Chaque rayon est une colonne ; on la
    // remonte du proche vers le lointain et chaque point VISIBLE du terrain peint la tranche
    // d'angle qu'il occupe : teinte selon la distance (vert proche, bleu pale loin), eclaircie ou
    // assombrie selon la pente, la mer en bleu. Une crete qui masque ce qui la suit est soulignee.
    // Derriere, en pale : l'horizon situe au-dela du rayon calcule (res.farSky).
    // col(bearing) -> [x, largeur] ou null (hors champ) ; yy(bearing, angle) -> y.
    function _vsPaintRelief(ctx, res, H, col, yy) {
        var rp = res.rayProf, R = res.radiusM, st = res.stepM, n = rp.length, r, k;
        var eqd = Math.max(2 * st, R / 20);
        // 1. horizon au-dela du rayon
        var fs = (res.farSky || []).filter(function(f) { return col(f.bearing); })
            .sort(function(a, b) { return col(a.bearing)[0] - col(b.bearing)[0]; });
        if (fs.length > 1) {
            var seg = [];
            var vide = function() {
                if (seg.length > 1) {
                    ctx.fillStyle = 'rgb(196,208,220)'; ctx.beginPath(); ctx.moveTo(seg[0][0], H);
                    seg.forEach(function(q) { ctx.lineTo(q[0], q[1]); });
                    ctx.lineTo(seg[seg.length - 1][0], H); ctx.closePath(); ctx.fill();
                    ctx.strokeStyle = 'rgba(120,140,160,0.9)'; ctx.lineWidth = 1; ctx.beginPath();
                    seg.forEach(function(q, qi) { if (qi) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
                    ctx.stroke();
                }
                seg = [];
            };
            fs.forEach(function(f) {
                if (f.ang > -89) { var c = col(f.bearing); seg.push([c[0] + c[1] / 2, yy(f.bearing, f.ang)]); }
                else vide();
            });
            vide();
        }
        // 2. ligne de crete adoucie : les marches dues au pas d'echantillonnage sont lissees sur
        //    cinq rayons, sauf rupture franche (falaise, changement de plan)
        var top = [];
        for (r = 0; r < n; r++) {
            var sm = 0, cnt = 0;
            // crete proche : peu de points la portent, les marches sont larges -> fenetre plus large
            var fen = (rp[r].sky.d < 12 * st) ? 8 : 2;
            for (var o = -fen; o <= fen; o++) {
                var q = rp[(r + o + n) % n];
                if (!res.full && (r + o < 0 || r + o >= n)) continue;
                if (Math.abs(q.sky.ang - rp[r].sky.ang) < 4 && Math.abs(q.sky.d - rp[r].sky.d) < 6 * st) {
                    var pds = fen + 1 - Math.abs(o); sm += q.sky.ang * pds; cnt += pds;
                }
            }
            top.push(cnt ? sm / cnt : rp[r].sky.ang);
        }
        // 3. le terrain, colonne par colonne
        for (r = 0; r < n; r++) {
            var p = rp[r], c = col(p.bearing);
            if (!c || !p.ang) continue;
            var x0 = c[0], w = c[1] + 0.7, cur = H, trou = false, prevA = null, prevD = 0, palier = -1;
            // sequence du proche au lointain : [distance, angle, visible, mer], points fins compris
            var seq = [];
            for (k = 0; k < p.vis.length; k++) seq.push([st * (k + 1), p.ang[k], p.vis[k] ? 1 : 0, (p.mer && p.mer[k]) ? 1 : 0]);
            if (p.pres) {
                for (k = 0; k < p.pres.d.length; k++) seq.push([p.pres.d[k], p.pres.a[k], p.pres.v[k], p.pres.m[k]]);
                seq.sort(function(u, v) { return u[0] - v[0]; });
            }
            for (k = 0; k < seq.length; k++) {
                var d = seq[k][0], a = seq[k][1];
                if (!seq[k][2]) { trou = true; prevA = a; prevD = d; continue; }
                var y = yy(p.bearing, (a >= p.sky.ang - 0.005) ? top[r] : a);
                if (y < cur) {
                    var t = Math.pow(Math.min(1, d / R), 0.6), cr, cg, cb;
                    if (seq[k][3]) { cr = 104 + 60 * t; cg = 150 + 40 * t; cb = 190 + 25 * t; }
                    else {
                        // pente le long du rayon : un versant qui monte face a l'observateur est plus clair
                        var zr = d * Math.tan(a * Math.PI / 180);
                        var zp = (prevA === null) ? zr : prevD * Math.tan(prevA * Math.PI / 180);
                        var pente = Math.max(-0.7, Math.min(0.9, (zr - zp) / Math.max(1, d - prevD)));
                        var lum = 0.86 + 0.34 * pente;
                        cr = (46 + 104 * t) * lum; cg = (120 + 60 * t) * lum; cb = (60 + 145 * t) * (0.9 + 0.1 * lum);
                    }
                    ctx.fillStyle = 'rgb(' + Math.round(Math.min(255, cr)) + ',' + Math.round(Math.min(255, cg)) + ',' + Math.round(Math.min(255, cb)) + ')';
                    ctx.fillRect(x0, y, w, cur - y);
                    if (trou && cur < H) { ctx.fillStyle = 'rgba(20,45,30,0.55)'; ctx.fillRect(x0, cur - 1.2, w, 1.4); }
                    // lignes d'egale distance (tous les R/20) : elles dessinent la forme des versants
                    var pal = Math.floor(d / eqd);
                    if (palier >= 0 && pal !== palier && !trou) { ctx.fillStyle = 'rgba(255,255,255,0.16)'; ctx.fillRect(x0, y, w, 1); }
                    palier = pal;
                    cur = y;
                }
                trou = false; prevA = a; prevD = d;
            }
            // filet de crete sur le ciel
            if (cur < H) { ctx.fillStyle = 'rgba(25,50,35,0.8)'; ctx.fillRect(x0, cur - 0.8, w, 1.5); }
        }
    }

    // Vue tangentielle: panorama (X=azimut, Y=angle vertical), colore distance,
    // + cibles proches projetees (visible/masque). Renvoie un dataURL.
    function _vsBuildPanorama(res) {
        var rp = res.rayProf;
        var azStart = res.full ? 0 : (res.azC - res.azW / 2);
        var azSpan = res.full ? 360 : res.azW;
        var PAD = 34;                                         // marge axes
        var W = Math.min(1800, Math.max(760, Math.round(azSpan * 4))) + PAD;
        var PW = W - PAD;                                     // largeur panorama
        var minA = 90, maxA = -90;
        rp.forEach(function(p) { if (p.sky.ang > maxA) maxA = p.sky.ang; });
        (res.farSky || []).forEach(function(f) { if (f.ang > maxA) maxA = f.ang; });
        res.targets.forEach(function(t) { if (!t.visible) return; if (t.ang < minA) minA = t.ang; if (t.ang > maxA) maxA = t.ang; });
        (res.peaks || []).forEach(function(p) { if (!p.visible) return; if (p.ang < minA) minA = p.ang; if (p.ang > maxA) maxA = p.ang; });
        (res.patrimoine || []).forEach(function(p) { if (!p.visible) return; if (p.ang < minA) minA = p.ang; if (p.ang > maxA) maxA = p.ang; });
        var topA = Math.min(75, Math.ceil(maxA + 4));
        var botA = Math.max(-35, Math.floor(Math.min(-4, minA - 3)));
        // Hauteur = MEME echelle angulaire que l'horizontale (1 deg vertical
        // = 1 deg horizontal) -> proportions realistes, plus de tassement.
        var pxDeg = PW / azSpan;
        var H = Math.max(200, Math.min(1100,
            Math.round((topA - botA) * pxDeg)));
        var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
        var ctx = cv.getContext('2d'); ctx.lineJoin = 'round';
        function X(az) { return PAD + ((az - azStart + 360) % 360) / azSpan * PW; }
        function Y(a) { return (topA - a) / (topA - botA) * H; }
        // Meta: mapping curseur <-> azimut/angle (sync vue planimetrique)
        res.panoMeta = { W: W, H: H, PAD: PAD, azStart: azStart, azSpan: azSpan,
                         PW: PW, topA: topA, botA: botA };
        var R = res.radiusM;
        function dCol(f) {
            return 'rgb(' + Math.round(46 + 70 * f) + ',' + Math.round(168 - 96 * f)
                + ',' + Math.round(84 + 150 * f) + ')';
        }
        // Ciel: degrade
        var sky = ctx.createLinearGradient(0, 0, 0, Y(0));
        sky.addColorStop(0, '#cfe0ee'); sky.addColorStop(1, '#eaf2f8');
        ctx.fillStyle = sky; ctx.fillRect(PAD, 0, PW, H);
        // Rayons tries par X (ordre azimut affiche)
        var ord = rp.slice().sort(function(a, b) { return X(a.bearing) - X(b.bearing); });
        var hasBands = !!(rp[0] && rp[0].bandMax && res.bandOut);
        function clY(a) { return Math.max(0, Math.min(H, Y(Math.min(a, topA)))); }
        if (rp[0] && rp[0].ang) {
            var colW = PW / azSpan * (res.rayStep || 1);
            _vsPaintRelief(ctx, res, H,
                function(b) { return [X(b) - colW / 2, colW]; },
                function(b, a) { return clY(a); });
        } else if (hasBands) {
            // RELIEFS SUPERPOSES: une couche de silhouette par tranche de
            // distance, peinte de l'ARRIERE vers l'AVANT. Estompage
            // atmospherique: loin = pale/bleute, proche = soutenu/vert.
            var NB = res.bandOut.length;
            var bandFill = function(t, al) {
                return 'rgba(' + Math.round(46 + 104 * t) + ',' + Math.round(120 + 60 * t)
                    + ',' + Math.round(60 + 145 * t) + ',' + al + ')';
            };
            var bandLine = function(t) {
                return 'rgba(' + Math.round((46 + 104 * t) * 0.55) + ','
                    + Math.round((120 + 60 * t) * 0.55) + ','
                    + Math.round((60 + 145 * t) * 0.6) + ',0.85)';
            };
            for (var bnd = NB - 1; bnd >= 0; bnd--) {
                var t = (NB > 1) ? bnd / (NB - 1) : 0;        // 0=proche 1=loin
                ctx.fillStyle = bandFill(t, 0.96 - 0.4 * t);
                ctx.beginPath();
                ctx.moveTo(X(ord[0].bearing), H);
                ord.forEach(function(p) {
                    var a = p.bandMax ? p.bandMax[bnd] : -90;
                    ctx.lineTo(X(p.bearing), a > -89 ? clY(a) : H);
                });
                ctx.lineTo(X(ord[ord.length - 1].bearing), H);
                ctx.closePath(); ctx.fill();
                ctx.lineWidth = (bnd === 0) ? 2 : 1.4;
                ctx.strokeStyle = bandLine(t);
                ctx.beginPath();
                var started = false;
                ord.forEach(function(p) {
                    var a = p.bandMax ? p.bandMax[bnd] : -90;
                    if (a > -89) {
                        var px = X(p.bearing), py = clY(a);
                        if (!started) { ctx.moveTo(px, py); started = true; }
                        else ctx.lineTo(px, py);
                    } else { started = false; }
                });
                ctx.stroke();
            }
        } else {
            // Repli: silhouette unique (anciens res sans bandMax)
            var grd = ctx.createLinearGradient(0, Y(maxA), 0, H);
            grd.addColorStop(0, '#6b8e4e'); grd.addColorStop(1, '#3d5230');
            ctx.fillStyle = grd; ctx.beginPath();
            ctx.moveTo(X(ord[0].bearing), H);
            ord.forEach(function(p) { ctx.lineTo(X(p.bearing), Y(p.sky.ang)); });
            ctx.lineTo(X(ord[ord.length - 1].bearing), H);
            ctx.closePath(); ctx.fill();
            ctx.lineWidth = 3;
            for (var i = 0; i < ord.length - 1; i++) {
                ctx.strokeStyle = dCol(Math.min(1, ord[i].sky.d / R));
                ctx.beginPath();
                ctx.moveTo(X(ord[i].bearing), Y(ord[i].sky.ang));
                ctx.lineTo(X(ord[i + 1].bearing), Y(ord[i + 1].sky.ang));
                ctx.stroke();
            }
        }
        // Grille angles verticaux + labels (axe gauche)
        ctx.strokeStyle = 'rgba(0,0,0,0.10)'; ctx.fillStyle = '#5a3a1a';
        ctx.font = '10px Segoe UI'; ctx.lineWidth = 1;
        for (var av = Math.ceil(botA / 10) * 10; av <= topA; av += 10) {
            var yy = Y(av);
            ctx.strokeStyle = (av === 0) ? 'rgba(0,0,0,0.4)' : 'rgba(0,0,0,0.10)';
            ctx.beginPath(); ctx.moveTo(PAD, yy); ctx.lineTo(W, yy); ctx.stroke();
            ctx.fillStyle = '#5a3a1a';
            ctx.fillText((av > 0 ? '+' : '') + av + '°', 2, Math.min(H - 2, Math.max(9, yy + 3)));
        }
        // Reperes azimut
        ctx.fillStyle = '#34495e'; ctx.font = 'bold 11px Segoe UI';
        var marks = res.full ? [[0, 'N'], [45, 'NE'], [90, 'E'], [135, 'SE'],
            [180, 'S'], [225, 'SO'], [270, 'O'], [315, 'NO']]
            : [[azStart, Math.round(azStart) + '°'], [res.azC, 'axe ' + res.azC + '°'],
               [(azStart + azSpan), Math.round((azStart + azSpan) % 360) + '°']];
        marks.forEach(function(mk) {
            var xx = X(mk[0]);
            ctx.strokeStyle = 'rgba(0,0,0,0.18)';
            ctx.beginPath(); ctx.moveTo(xx, 0); ctx.lineTo(xx, H); ctx.stroke();
            ctx.fillStyle = '#34495e';
            ctx.fillText(mk[1], Math.min(W - 26, xx + 3), 12);
        });
        var lblRects = [];  // anti-chevauchement des etiquettes (3 types)
        // Cibles projetees: UNIQUEMENT celles strictement visibles depuis le
        // point de vue (les masquees ne sont pas positionnees sur la vue).
        res.targets.slice().sort(_vsByDist).forEach(function(t) {
            if (!t.visible) return;
            if (!res.full) {
                var dd = Math.abs(((t.bearing - res.azC + 540) % 360) - 180);
                if (dd > res.azW / 2) return;
            }
            var x = X(t.bearing), y = Y(t.ang);
            var tc = _vsPtCol('target', t.dist, R), trr = _vsPtR(t.dist, R);
            ctx.strokeStyle = 'rgba(39,174,96,0.45)';
            ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, Y(0)); ctx.stroke();
            ctx.beginPath(); ctx.arc(x, y, trr, 0, 2 * Math.PI);
            ctx.fillStyle = tc;
            ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
            if (t.name) {
                _vsPlaceLabel(ctx, lblRects, x, y,
                    t.name + (t.visible ? '' : ' (masque)'),
                    '10px Segoe UI', '#1b2631', W, H);
            }
        });
        // Sommets nommes (OSM) : UNIQUEMENT ceux dans le champ de visibilite
        // (les masques ne sont plus positionnes sur la vue).
        (res.peaks || []).slice().sort(_vsByDist).forEach(function(p) {
            if (!p.visible) return;
            if (!res.full) {
                var dp = Math.abs(((p.bearing - res.azC + 540) % 360) - 180);
                if (dp > res.azW / 2) return;
            }
            var x = X(p.bearing), y = Y(p.ang);
            var pr = _vsPtR(p.dist, R) + 1;
            ctx.strokeStyle = 'rgba(138,90,43,0.4)';
            ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, Y(0)); ctx.stroke();
            ctx.setLineDash([]);
            ctx.beginPath();                                  // triangle (mont)
            ctx.moveTo(x, y - pr); ctx.lineTo(x - pr, y + pr * 0.66);
            ctx.lineTo(x + pr, y + pr * 0.66);
            ctx.closePath(); ctx.fillStyle = _vsPtCol(_vsKind(p.nature), p.dist, R); ctx.fill();
            ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.3; ctx.stroke();
            _vsPlaceLabel(ctx, lblRects, x, y,
                p.name + (p.elev ? ' ' + p.elev + ' m' : ''),
                'italic 10px Segoe UI', '#5a3a1a', W, H);
        });
        // Points Patrimoine (losange rose) : UNIQUEMENT ceux dans le champ de
        // visibilite (les masques ne sont pas positionnes sur la vue).
        (res.patrimoine || []).slice().sort(_vsByDist).forEach(function(p) {
            if (!p.visible) return;
            if (!res.full) {
                var dp = Math.abs(((p.bearing - res.azC + 540) % 360) - 180);
                if (dp > res.azW / 2) return;
            }
            var x = X(p.bearing), y = Y(p.ang);
            var qr = _vsPtR(p.dist, R) + 0.5;
            ctx.strokeStyle = 'rgba(232,69,143,0.45)';
            ctx.setLineDash([2, 3]); ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, Y(0)); ctx.stroke();
            ctx.setLineDash([]);
            ctx.beginPath();                                  // losange
            ctx.moveTo(x, y - qr); ctx.lineTo(x + qr, y);
            ctx.lineTo(x, y + qr); ctx.lineTo(x - qr, y);
            ctx.closePath(); ctx.fillStyle = _vsPtCol('patri', p.dist, R); ctx.fill();
            ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.3; ctx.stroke();
            _vsPlaceLabel(ctx, lblRects, x, y, (p.name || 'Patrimoine'),
                '10px Segoe UI', '#c0317a', W, H);
        });
        // Legende profondeur (meme echelle que les couches de relief:
        // proche = vert soutenu -> loin = bleu pale / estompe)
        var lgX = PAD + 8, lgY = H - 14, lgW = 130;
        var lg = ctx.createLinearGradient(lgX, 0, lgX + lgW, 0);
        lg.addColorStop(0, 'rgb(46,120,60)');
        lg.addColorStop(0.5, 'rgb(98,150,132)');
        lg.addColorStop(1, 'rgb(150,180,205)');
        ctx.fillStyle = lg; ctx.fillRect(lgX, lgY, lgW, 8);
        ctx.strokeStyle = 'rgba(0,0,0,0.25)'; ctx.lineWidth = 1;
        ctx.strokeRect(lgX, lgY, lgW, 8);
        ctx.fillStyle = '#1b2631'; ctx.font = '9px Segoe UI';
        ctx.fillText('proche', lgX, lgY - 2);
        ctx.fillText((R / 1000) + ' km', lgX + lgW - 28, lgY - 2);
        return cv.toDataURL('image/png');
    }

    // 2e vue tangentielle: PROJECTION RECTILIGNE (pinhole / "appareil photo").
    // Perspective reelle: droites conservees, ecartement naturel. Centree sur
    // l'axe du secteur (ou la direction du relief le plus haut en 360),
    // champ de vision limite. Uniquement les elements strictement visibles.
    function _vsBuildPanoramaPerspective(res) {
        var rp = res.rayProf;
        if (!rp || !rp.length) return null;
        var R = res.radiusM, D2R = Math.PI / 180;
        // Centre + champ de vision. L'utilisateur peut pivoter (res.perspAz)
        // et changer l'angle (res.perspFov) depuis la fenetre de resultat.
        var cAz, hfov;
        if (res.full) {
            var top = rp[0];
            rp.forEach(function(p) { if (p.sky.ang > top.sky.ang) top = p; });
            cAz = top.bearing; hfov = 90;
        } else {
            cAz = res.azC; hfov = Math.min(Math.max(res.azW, 20), 110);
        }
        if (typeof res.perspAz === 'number' && isFinite(res.perspAz)) {
            cAz = ((res.perspAz % 360) + 360) % 360;
        }
        if (typeof res.perspFov === 'number' && isFinite(res.perspFov)) {
            hfov = Math.max(30, Math.min(140, res.perspFov));
        }
        function azp(bearing) { return ((bearing - cAz + 540) % 360) - 180; }  // deg
        function inFov(a) { return Math.abs(a) <= hfov / 2 + 0.5; }
        var W = 1100, cx = W / 2;
        var f = (W / 2) / Math.tan((hfov / 2) * D2R);
        // Extremes verticaux (visibles, dans le champ)
        var eMax = -90, eMin = 90;
        rp.forEach(function(p) {
            if (!inFov(azp(p.bearing))) return;
            if (p.sky.ang > eMax) eMax = p.sky.ang;
            if (p.sky.ang < eMin) eMin = p.sky.ang;
        });
        (res.targets || []).forEach(function(t) {
            if (!t.visible || !inFov(azp(t.bearing))) return;
            if (t.ang > eMax) eMax = t.ang; if (t.ang < eMin) eMin = t.ang;
        });
        (res.peaks || []).forEach(function(t) {
            if (!t.visible || !inFov(azp(t.bearing))) return;
            if (t.ang > eMax) eMax = t.ang; if (t.ang < eMin) eMin = t.ang;
        });
        (res.patrimoine || []).forEach(function(t) {
            if (!t.visible || !inFov(azp(t.bearing))) return;
            if (t.ang > eMax) eMax = t.ang; if (t.ang < eMin) eMin = t.ang;
        });
        if (eMax < -89) { eMax = 10; eMin = -5; }
        eMax = Math.min(80, eMax + 3); eMin = Math.max(-30, Math.min(-3, eMin - 2));
        var eMid = (eMax + eMin) / 2;
        var halfV = (eMax - eMin) / 2 + 5;          // demi-champ vertical (+marge)
        var H = Math.round(Math.max(300, Math.min(1000,
            2 * f * Math.tan(halfV * D2R))));
        var cy = H / 2 + f * Math.tan(eMid * D2R);  // horizon (e=0) -> y=cy
        var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
        var ctx = cv.getContext('2d'); ctx.lineJoin = 'round';
        function dCol(fr) {
            return 'rgb(' + Math.round(46 + 70 * fr) + ',' + Math.round(168 - 96 * fr)
                + ',' + Math.round(84 + 150 * fr) + ')';
        }
        // Projection pinhole: x = cx + f*tan(a) ; y = cy - f*tan(e)/cos(a)
        function projX(a) { return cx + f * Math.tan(a * D2R); }
        function projY(a, e) { return cy - f * Math.tan(e * D2R) / Math.cos(a * D2R); }
        var horizonY = cy;  // e=0 -> y=cy (droite)
        // Ciel
        var sky = ctx.createLinearGradient(0, 0, 0, horizonY);
        sky.addColorStop(0, '#cfe0ee'); sky.addColorStop(1, '#eaf2f8');
        ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
        // Rayons dans le champ, tries par azimut affiche
        var ord = rp.filter(function(p) { return inFov(azp(p.bearing)); })
            .sort(function(a, b) { return azp(a.bearing) - azp(b.bearing); });
        var hasBands = !!(rp[0] && rp[0].bandMax && res.bandOut);
        function pclY(a, e) { return Math.max(0, Math.min(H, projY(a, e))); }
        if (ord.length >= 2 && rp[0] && rp[0].ang) {
            var hrs = (res.rayStep || 1) / 2;
            _vsPaintRelief(ctx, res, H,
                function(b) {
                    var a = azp(b);
                    if (!inFov(a) || Math.abs(a) > 85) return null;
                    var xa = projX(a - hrs), xb = projX(a + hrs);
                    return [xa, xb - xa];
                },
                function(b, e) { return pclY(azp(b), e); });
        } else if (ord.length >= 2 && hasBands) {
            // Reliefs superposes par tranche de distance (arriere->avant) +
            // estompage atmospherique (loin = pale/bleute, proche = vert).
            var NB = res.bandOut.length;
            var bFill = function(t, al) {
                return 'rgba(' + Math.round(46 + 104 * t) + ',' + Math.round(120 + 60 * t)
                    + ',' + Math.round(60 + 145 * t) + ',' + al + ')';
            };
            var bLine = function(t) {
                return 'rgba(' + Math.round((46 + 104 * t) * 0.55) + ','
                    + Math.round((120 + 60 * t) * 0.55) + ','
                    + Math.round((60 + 145 * t) * 0.6) + ',0.85)';
            };
            for (var bnd = NB - 1; bnd >= 0; bnd--) {
                var t = (NB > 1) ? bnd / (NB - 1) : 0;
                ctx.fillStyle = bFill(t, 0.96 - 0.4 * t);
                ctx.beginPath();
                ctx.moveTo(projX(azp(ord[0].bearing)), H);
                ord.forEach(function(p) {
                    var a = azp(p.bearing), v = p.bandMax ? p.bandMax[bnd] : -90;
                    ctx.lineTo(projX(a), v > -89 ? pclY(a, v) : H);
                });
                ctx.lineTo(projX(azp(ord[ord.length - 1].bearing)), H);
                ctx.closePath(); ctx.fill();
                ctx.lineWidth = (bnd === 0) ? 2 : 1.4; ctx.strokeStyle = bLine(t);
                ctx.beginPath();
                var st0 = false;
                ord.forEach(function(p) {
                    var a = azp(p.bearing), v = p.bandMax ? p.bandMax[bnd] : -90;
                    if (v > -89) {
                        var px = projX(a), py = pclY(a, v);
                        if (!st0) { ctx.moveTo(px, py); st0 = true; }
                        else ctx.lineTo(px, py);
                    } else { st0 = false; }
                });
                ctx.stroke();
            }
        } else if (ord.length >= 2) {
            var grd = ctx.createLinearGradient(0, Math.max(0, projY(0, eMax)), 0, H);
            grd.addColorStop(0, '#6b8e4e'); grd.addColorStop(1, '#3d5230');
            ctx.fillStyle = grd; ctx.beginPath();
            ctx.moveTo(projX(azp(ord[0].bearing)), H);
            ord.forEach(function(p) {
                var a = azp(p.bearing); ctx.lineTo(projX(a), projY(a, p.sky.ang));
            });
            ctx.lineTo(projX(azp(ord[ord.length - 1].bearing)), H);
            ctx.closePath(); ctx.fill();
        }
        // Horizon (droite) + grille d'angles verticaux (courbes echantillonnees)
        ctx.strokeStyle = 'rgba(0,0,0,0.40)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, horizonY); ctx.lineTo(W, horizonY); ctx.stroke();
        ctx.font = '10px Segoe UI';
        for (var ev = Math.ceil(eMin / 10) * 10; ev <= eMax; ev += 10) {
            if (ev === 0) continue;
            ctx.strokeStyle = 'rgba(0,0,0,0.10)'; ctx.beginPath();
            for (var aa = -hfov / 2, first = true; aa <= hfov / 2; aa += 3) {
                var yy = projY(aa, ev);
                if (first) { ctx.moveTo(projX(aa), yy); first = false; }
                else ctx.lineTo(projX(aa), yy);
            }
            ctx.stroke();
            ctx.fillStyle = '#5a3a1a';
            ctx.fillText((ev > 0 ? '+' : '') + ev + '°', cx + 3,
                Math.min(H - 2, Math.max(9, projY(0, ev) - 2)));
        }
        // Reperes azimut (lignes verticales) : cardinaux ou bornes du secteur
        ctx.font = 'bold 11px Segoe UI';
        var allMarks = res.full
            ? [[0, 'N'], [45, 'NE'], [90, 'E'], [135, 'SE'], [180, 'S'],
               [225, 'SO'], [270, 'O'], [315, 'NO']]
            : [[(res.azC - res.azW / 2 + 360) % 360, ''], [res.azC, 'axe'],
               [(res.azC + res.azW / 2) % 360, '']];
        allMarks.forEach(function(mk) {
            var a = azp(mk[0]); if (!inFov(a)) return;
            var xx = projX(a);
            ctx.strokeStyle = 'rgba(0,0,0,0.18)'; ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(xx, 0); ctx.lineTo(xx, H); ctx.stroke();
            ctx.fillStyle = '#34495e';
            ctx.fillText(mk[1] || (Math.round(mk[0]) + '°'),
                Math.min(W - 28, xx + 3), 12);
        });
        // Cibles (cercle), sommets (triangle), patrimoine (losange).
        // Tous affiches dans le champ ; non visibles grises.
        var lblRects = [];  // anti-chevauchement des etiquettes
        function drawPin(o, kind) {
            var a = azp(o.bearing); if (!inFov(a)) return;
            // Tous (cibles, sommets, patrimoine) : uniquement si dans le
            // champ de visibilite (les masques ne sont plus positionnes).
            if (!o.visible) return;
            var x = projX(a), y = projY(a, o.ang);
            // Cible/perso = cercle vert ; patrimoine = losange rose ; sommet,
            // col, village, lac = triangle, distingues par la couleur (_vsPtCol).
            var isCible = (kind === 'target' || kind === 'cible');
            var col = _vsPtCol(kind, o.dist, R);
            var rr = _vsPtR(o.dist, R);
            ctx.strokeStyle = (kind === 'patri' ? 'rgba(232,69,143,0.4)'
                : isCible ? 'rgba(39,174,96,0.4)' : 'rgba(138,90,43,0.4)');
            if (!isCible) ctx.setLineDash(kind === 'patri' ? [2, 3] : [3, 3]);
            ctx.lineWidth = 1; ctx.beginPath();
            ctx.moveTo(x, y); ctx.lineTo(x, horizonY); ctx.stroke();
            ctx.setLineDash([]);
            ctx.beginPath();
            if (kind === 'patri') {
                ctx.moveTo(x, y - rr); ctx.lineTo(x + rr, y);
                ctx.lineTo(x, y + rr); ctx.lineTo(x - rr, y); ctx.closePath();
            } else if (isCible) {
                ctx.arc(x, y, rr, 0, 2 * Math.PI);
            } else {
                ctx.moveTo(x, y - rr - 1); ctx.lineTo(x - rr - 1, y + rr * 0.66);
                ctx.lineTo(x + rr + 1, y + rr * 0.66); ctx.closePath();
            }
            ctx.fillStyle = col; ctx.fill();
            ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.4; ctx.stroke();
            if (o.name) {
                _vsPlaceLabel(ctx, lblRects, x, y,
                    o.name + ((!isCible && kind !== 'patri' && o.elev) ? ' ' + o.elev + ' m' : ''),
                    (isCible ? '' : 'italic ') + '10px Segoe UI',
                    kind === 'patri' ? '#c0317a' : isCible ? '#1b2631' : '#5a3a1a',
                    W, H);
            }
        }
        (res.targets || []).slice().sort(_vsByDist).forEach(function(t) { drawPin(t, 'target'); });
        (res.peaks || []).slice().sort(_vsByDist).forEach(function(p) { drawPin(p, _vsKind(p.nature)); });
        (res.patrimoine || []).slice().sort(_vsByDist).forEach(function(p) { drawPin(p, 'patri'); });
        // Legende
        ctx.fillStyle = 'rgba(255,255,255,0.78)'; ctx.fillRect(6, H - 30, 250, 24);
        ctx.fillStyle = '#1b2631'; ctx.font = '10px Segoe UI';
        ctx.fillText('Perspective · axe ' + Math.round(cAz) + '° · champ '
            + Math.round(hfov) + '°', 10, H - 14);
        var lgX = 10, lgY = H - 10, lgW = 110;
        var lg = ctx.createLinearGradient(lgX, 0, lgX + lgW, 0);
        lg.addColorStop(0, dCol(0)); lg.addColorStop(1, dCol(1));
        ctx.fillStyle = lg; ctx.fillRect(lgX + 130, lgY - 6, lgW, 6);
        res.perspMeta = { mode: 'persp', W: W, H: H, cx: cx, cy: cy, f: f,
                          cAz: cAz, hfov: hfov };
        return cv.toDataURL('image/png');
    }

    // Enregistre la vue SUR LA CARTE collaborative: polygone du champ
    // visible (contour exterieur approx) + point d'observation, via
    // custom_features (compatible file hors-ligne, partage avec tous).
    function _vsSaveToMap(res) {
        var SU = window.SUPABASE_URL, SK = window.SUPABASE_KEY;
        if (!SU || !SK) { showToast('Partage indisponible (Supabase absent).', 5000); return; }
        if (!confirm('Enregistrer ce champ de visibilite sur la carte collaborative '
            + '(visible par tous) ?')) return;
        // Empreinte FIDELE: MultiPolygon des cellules reellement visibles
        // (meme condition stricte que le rendu : les 2 rayons voisins voient
        // le bord exterieur). Les vallees masquees restent en creux -> pas de
        // contour englobant qui surestimerait la zone visible.
        var rp = res.rayProf, st = res.stepM, N = res.N, nR = res.nRays;
        function ll(ri, ki) {  // [lon,lat] arrondi
            var pos = (ki === 0) ? [res.lat, res.lon]
                : _vsDest(res.lat, res.lon, st * ki, rp[ri].bearing);
            return [+pos[1].toFixed(6), +pos[0].toFixed(6)];
        }
        var multi = [];
        for (var ri = 0; ri < nR - (res.full ? 0 : 1); ri++) {
            var ri2 = (ri + 1) % nR;
            var va = rp[ri].vis, vb = rp[ri2].vis, k = 0;
            while (k < N) {
                if (!(va[k] && vb[k])) { k++; continue; }
                var k0 = k;
                while (k < N && va[k] && vb[k]) k++;
                var k1 = k - 1;  // run visible [k0..k1]
                multi.push([[ ll(ri, k0), ll(ri, k1 + 1),
                              ll(ri2, k1 + 1), ll(ri2, k0), ll(ri, k0) ]]);
            }
        }
        if (!multi.length) { showToast('Aucune zone visible a enregistrer.', 5000); return; }
        var nVis = res.targets.filter(function(t) { return t.visible; }).length;
        var desc = 'Champ de visibilite · rayon ' + (res.radiusM / 1000) + ' km · '
            + (res.full ? '360 deg' : 'secteur ' + res.azW + ' deg (axe ' + res.azC + ')')
            + ' · obs +' + res.obsH + ' m (sol ~' + res.obsElev + ' m) · '
            + res.targets.length + ' pts proches, ' + nVis + ' visibles';
        var pid = (window.DRAWING_PROJET_ID || window.PROJET_ID || null);
        var auteur = (window.CONTRIBUTEUR || window.contributeurActuel || 'Viewshed');
        function post(body) {
            return fetch(SU + '/rest/v1/custom_features', {
                method: 'POST',
                headers: {
                    'apikey': SK, 'Authorization': 'Bearer ' + SK,
                    'Content-Type': 'application/json', 'Prefer': 'return=minimal'
                },
                body: JSON.stringify(body)
            });
        }
        showToast('Enregistrement sur la carte...', 3000);
        post({
            projet_id: pid, feature_type: 'polygon',
            geometry: { type: 'MultiPolygon', coordinates: multi },
            name: res.name, description: desc, category: 'Visibilite',
            color: '#1e8449', auteur: auteur
        }).then(function() {
            return post({
                projet_id: pid, feature_type: 'point',
                geometry: { type: 'Point', coordinates: [+res.lon.toFixed(6), +res.lat.toFixed(6)] },
                name: 'Observation — ' + res.name,
                description: 'Point d\'observation du champ de visibilite. ' + desc,
                category: 'Visibilite', color: '#c0392b', auteur: auteur
            });
        }).then(function(r) {
            if (r && (r.ok || r.status === 201 || r.status === 204)) {
                showToast('Champ de visibilite enregistre sur la carte.', 5000);
                if (typeof window.loadCustomFeatures === 'function') {
                    setTimeout(function() { window.loadCustomFeatures(); }, 600);
                }
            } else if (r && r.status === 202) {
                showToast('Hors-ligne: enregistrement en file, publie au retour reseau.', 6000);
            } else {
                showToast('Echec de l\'enregistrement (HTTP ' + (r ? r.status: '?') + ').', 6000);
            }
        }).catch(function(e) {
            showToast('Echec: ' + (e && e.message ? e.message: 'erreur reseau'), 6000);
        });
    }

    function _vsResultModal(res) {
        var m = document.createElement('div');
        m.id = 'pwaVSres';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:100070;' +
            'display:flex;align-items:center;justify-content:center;padding:14px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        var nVis = (res.targets || []).filter(function(t) { return t.visible; }).length;
        var canMap = !!(res.rayProf && res.stepM && res.N);
        var hasMini = !!(res.bounds && res.planiURL);
        var _vsMode = 'cyl';  // 'cyl' (panoramique) | 'persp' (rectiligne)
        var _setPerspAz = null, _perspTmr = null;  // pilotage perspective depuis la mini-carte
        var _vsEnlarged = false;  // fenetre tangentielle agrandie (plein ecran)
        function _curPanoURL() {
            return (_vsMode === 'persp' && res.perspectiveURL)
                ? res.perspectiveURL: res.panoramaURL;
        }
        m.innerHTML =
            '<div id="pwaVScard" style="background:#fff;border-radius:12px;max-width:96vw;max-height:92vh;overflow:auto;padding:16px 18px;box-sizing:border-box;">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:12px;">' +
            '<h2 style="margin:0;font-size:16px;color:#262330;">Vue tangentielle</h2>' +
            '<button id="pwaVSc" style="background:none;border:none;font-size:22px;cursor:pointer;color:#8a7f76;">&times;</button>' +
            '</div>' +
            '<div id="pwaVSinfo" style="font-size:11px;line-height:1.5;color:#8a7f76;margin-bottom:8px;"></div>' +
            (res.perspectiveURL ? '<div style="display:flex;gap:6px;margin-bottom:8px;">' +
            '<button id="pwaVSmCyl" style="border:none;border-radius:6px;padding:7px 12px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);background:var(--prim,#8b4513);color:#fff;">Panoramique</button>' +
            '<button id="pwaVSmPersp" style="border:none;border-radius:6px;padding:7px 12px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);background:#eceeec;color:#262330;">Perspective</button>' +
            '</div>' +
            '<div id="pwaVSpctl" style="display:none;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px;font:600 11px var(--sans,Segoe UI,sans-serif);color:#262330;">' +
            '<label style="display:flex;align-items:center;gap:5px;">Direction <span id="pwaVSpazv">0</span>°' +
            '<input type="range" id="pwaVSpaz" min="0" max="359" step="1" value="0" style="width:160px;"></label>' +
            '<button id="pwaVSpazL" title="Pivoter a gauche" style="border:1px solid #aeb4b2;background:#eceeec;border-radius:6px;padding:4px 9px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">◄</button>' +
            '<button id="pwaVSpazR" title="Pivoter a droite" style="border:1px solid #aeb4b2;background:#eceeec;border-radius:6px;padding:4px 9px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">►</button>' +
            '<label style="display:flex;align-items:center;gap:5px;">Champ ' +
            '<select id="pwaVSpfov" style="padding:4px;border:1px solid #aeb4b2;border-radius:6px;">' +
            '<option value="60">60°</option><option value="90" selected>90°</option>' +
            '<option value="120">120°</option><option value="140">140°</option></select></label>' +
            '</div>' : '') +
            '<div style="display:flex;gap:14px;flex-wrap:wrap;align-items:flex-start;">' +
            '<div style="flex:1 1 520px;min-width:280px;">' +
            '<canvas id="pwaVSpano" style="display:block;width:100%;border:1px solid #aeb4b2;border-radius:6px;cursor:crosshair;touch-action:none;"></canvas>' +
            '</div>' +
            (hasMini ? '<div style="flex:0 0 auto;text-align:center;">' +
            '<canvas id="pwaVSmini" style="display:block;border:1px solid #aeb4b2;border-radius:6px;cursor:crosshair;touch-action:none;background:#eef3f6;"></canvas>' +
            '<div style="font-size:10px;color:#8a7f76;margin-top:3px;">Vue planimetrique</div></div>' : '') +
            '</div>' +
            '<div id="pwaVSread" style="font-size:12px;color:#262330;margin-top:8px;min-height:16px;">Survoler une vue pour se reperer sur l\'autre.</div>' +
            '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px;flex-wrap:wrap;">' +
            '<button id="pwaVSbig" style="background:#fff;color:#262330;border:1px solid #aeb4b2;padding:9px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Agrandir</button>' +
            '<button id="pwaVScam" style="background:#fff;color:#262330;border:1px solid #aeb4b2;padding:9px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Camera</button>' +
            '<button id="pwaVScamCal" title="Ouvrir la camera en mode calage: superposer la silhouette figee de cette perspective et orienter le telephone pour la faire coincider avec le reel" style="background:#fff;color:#262330;border:1px solid #aeb4b2;padding:9px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Camera: caler sur cette vue</button>' +
            '<button id="pwaVSdl" style="background:#fff;color:#262330;border:1px solid #aeb4b2;padding:9px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Telecharger</button>' +
            (canMap ? '<button id="pwaVSmap" style="background:#fff;color:#262330;border:1px solid #aeb4b2;padding:9px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Enregistrer sur la carte</button>' : '') +
            '<button id="pwaVSsave" style="background:#262330;color:#fff;border:1px solid #262330;padding:9px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Enregistrer cette vue</button>' +
            '<button id="pwaVSclose" style="background:#fff;color:#262330;border:1px solid #aeb4b2;padding:9px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Fermer</button>' +
            '</div></div>';
        if (typeof L !== 'undefined' && L.DomEvent) { L.DomEvent.disableClickPropagation(m); L.DomEvent.disableScrollPropagation(m); }
        function close() { m.remove(); }
        m.querySelector('#pwaVSc').onclick = close;
        m.querySelector('#pwaVSclose').onclick = close;
        m.onclick = function(e) { if (e.target === m) close(); };
        var mapBtn = m.querySelector('#pwaVSmap');
        if (mapBtn) mapBtn.onclick = function() { _vsSaveToMap(res); };
        m.querySelector('#pwaVSsave').onclick = function() {
            var nm = prompt('Nom de la vue:', res.name);
            if (nm == null) return;
            res.name = (nm || res.name).trim();
            _vsDbPut({
                id: res.id, name: res.name, lat: res.lat, lon: res.lon,
                obsH: res.obsH, obsElev: res.obsElev, radiusM: res.radiusM,
                azC: res.azC, azW: res.azW, full: res.full, date: res.date,
                projet_id: (window.DRAWING_PROJET_ID || window.PROJET_ID || null),
                panoramaURL: res.panoramaURL, planiURL: res.planiURL, planiOp: res.planiOp,
                perspectiveURL: res.perspectiveURL, perspMeta: res.perspMeta,
                bounds: res.bounds, panoMeta: res.panoMeta,
                // Donnees geometriques legeres -> la vue camera retrouve sa
                // silhouette de relief et le champ de visibilite sur la
                // mini-carte quand on "Revoir" + Camera une vue enregistree.
                // On omet maxAng (gros tableau par cellule, non necessaire
                // a l'affichage: reliefAt et drawRelief degradent vers sky).
                bandOut: res.bandOut || [],
                rayProf: (res.rayProf || []).map(function(r) {
                    return { bearing: r.bearing, sky: r.sky, bandMax: r.bandMax };
                }),
                visPts: (function() {
                    var vp = res.visPts || [];
                    var step = Math.max(1, Math.ceil(vp.length / 600));
                    var out = [];
                    for (var i = 0; i < vp.length; i += step) {
                        out.push({ lat: vp[i].lat, lon: vp[i].lon, d: vp[i].d });
                    }
                    return out;
                })(),
                targets: (res.targets || []).map(function(t) {
                    return { name: t.name, lat: t.lat, lon: t.lon,
                             dist: Math.round(t.dist), visible: t.visible };
                }),
                peaks: (res.peaks || []).map(function(p) {
                    return { name: p.name, lat: p.lat, lon: p.lon,
                             dist: Math.round(p.dist), elev: p.elev,
                             bearing: p.bearing, ang: p.ang, visible: p.visible };
                }),
                patrimoine: (res.patrimoine || []).map(function(p) {
                    return { name: p.name, lat: p.lat, lon: p.lon,
                             dist: Math.round(p.dist), nature: p.nature,
                             bearing: p.bearing, ang: p.ang, visible: p.visible };
                })
            }).then(function() { showToast('Vue enregistree: ' + res.name, 4000); });
        };
        // Agrandir: panorama plein ecran, defilement horizontal (lecture fine)
        // Agrandir : bascule TOUTE la fenetre en quasi plein ecran (panorama
        // OU perspective + mini-carte planimetrique en grand, ensemble), avec
        // recalcul des deux canvas. Re-clic = revenir a la taille normale.
        m.querySelector('#pwaVSbig').onclick = function() {
            _vsSetEnlarged(!_vsEnlarged);
        };
        // Vue Camera (realite augmentee legere) : flux camera + cap boussole
        // + overlay approximatif des elements visibles + liste du secteur.
        m.querySelector('#pwaVScam').onclick = function() { _vsQuandPrets(res, function() { _vsCameraView(res); }); };
        var camCalBtn = m.querySelector('#pwaVScamCal');
        if (camCalBtn) camCalBtn.onclick = function() {
            // Az de la perspective courante (modifiable par le slider direction)
            var az = (typeof res.perspAz === 'number')
                ? ((res.perspAz % 360) + 360) % 360 : 0;
            var fov = (typeof res.perspFov === 'number') ? res.perspFov: null;
            _vsQuandPrets(res, function() { _vsCameraView(res, { calibAz: az, calibFov: fov }); });
        };
        // Telecharger en local: PNG du panorama + JSON des donnees de la vue
        m.querySelector('#pwaVSdl').onclick = function() {
            var safe = (res.name || 'vue-tangentielle')
                .replace(/[^\w\- ]+/g, '_').slice(0, 60);
            function dl(href, fname, revoke) {
                var a = document.createElement('a');
                a.href = href; a.download = fname;
                document.body.appendChild(a); a.click();
                setTimeout(function() {
                    if (revoke) URL.revokeObjectURL(href);
                    if (a.parentNode) a.parentNode.removeChild(a);
                }, 1500);
            }
            var _pu = _curPanoURL();
            if (_pu) dl(_pu, safe + (_vsMode === 'persp' ? '-perspective' : '-tangentielle') + '.png', false);
            // Vue planimetrique associee (raster du champ de visibilite vu du
            // dessus) : telechargee aussi quand elle existe. Leger differe
            // pour ne pas declencher 3 telechargements sur la meme frame.
            if (res.planiURL) {
                setTimeout(function() {
                    dl(res.planiURL, safe + '-planimetrique.png', false);
                }, 150);
            }
            var data = {
                name: res.name, date: res.date, lat: res.lat, lon: res.lon,
                obsH: res.obsH, obsElev: res.obsElev, radiusM: res.radiusM,
                azC: res.azC, azW: res.azW, full: res.full,
                targets: res.targets || [], peaks: res.peaks || []
            };
            var blob = new Blob([JSON.stringify(data, null, 2)],
                                { type: 'application/json' });
            var ju = URL.createObjectURL(blob);
            setTimeout(function() { dl(ju, safe + '.json', true); }, 300);
            showToast('Telechargement: ' + (_vsMode === 'persp' ? 'perspective' : 'panorama')
                + ' PNG' + (res.planiURL ? ' + vue planimetrique PNG' : '')
                + ' + donnees JSON.', 4000);
        };

        // ---- Curseur synchronise panorama <-> mini-carte planimetrique ----
        var pano = m.querySelector('#pwaVSpano');
        var mini = m.querySelector('#pwaVSmini');
        var readEl = m.querySelector('#pwaVSread');
        var pImg = new Image(), mImg = new Image();
        var pReady = false, mReady = false;
        // panoMeta: defaut si vue ancienne sans meta
        var pm = res.panoMeta || {
            PAD: 34, azStart: res.full ? 0 : (res.azC - res.azW / 2),
            azSpan: res.full ? 360 : res.azW, topA: null, botA: null
        };
        var b = res.bounds;
        var south, west, north, east;
        if (b) { south = b[0][0]; west = b[0][1]; north = b[1][0]; east = b[1][1]; }
        // Relief a l'azimut az. Si dist fournie (survol mini-carte) -> angle
        // de la silhouette JUSQU'A cette distance (maxAng cumule) : la pastille
        // suit le relief proche pointe, et non plus la crete la plus lointaine.
        function reliefAt(az, dist) {
            if (!res.rayProf) return null;
            var best = null, bd = 999;
            res.rayProf.forEach(function(p) {
                var df = Math.abs(((p.bearing - az + 540) % 360) - 180);
                if (df < bd) { bd = df; best = p; }
            });
            if (!best) return null;
            if (dist == null || !res.stepM || !best.maxAng) {
                return { d: best.sky.d, ang: best.sky.ang };
            }
            var nn = (res.N || best.maxAng.length);
            var ki = Math.min(nn - 1, Math.max(0, Math.round(dist / res.stepM) - 1));
            var a = (best.maxAng[ki] != null) ? best.maxAng[ki] : best.sky.ang;
            return { d: dist, ang: a };
        }
        function crestInfo(az) { return reliefAt(az, null); }
        function crestD(az) { var c = crestInfo(az); return c ? c.d: null; }
        // Couleur "profondeur" = meme echelle que les couches de relief:
        // proche = vert, loin = bleu pale -> lecture instinctive proche/loin.
        function _depthCol(d) {
            var t = Math.max(0, Math.min(1, d / (res.radiusM || 1)));
            return 'rgb(' + Math.round(46 + 104 * t) + ',' + Math.round(120 + 60 * t)
                + ',' + Math.round(60 + 145 * t) + ')';
        }
        function _distTxt(d) {
            return d >= 1000 ? (d / 1000).toFixed(d >= 10000 ? 0 : 1) + ' km'
                : Math.round(d) + ' m';
        }
        function drawPano(az, vAng, dist) {
            if (!pReady) return;
            var w = pano.width, h = pano.height;
            var g = pano.getContext('2d');
            g.clearRect(0, 0, w, h); g.drawImage(pImg, 0, 0, w, h);
            if (az == null) return;
            var x, crestY = null, crossY = null;
            var ci = reliefAt(az, dist);
            if (_vsMode === 'persp' && res.perspMeta) {
                var P = res.perspMeta;
                var a = ((az - P.cAz + 540) % 360) - 180;
                a = Math.max(-P.hfov / 2, Math.min(P.hfov / 2, a));
                x = (P.cx + P.f * Math.tan(a * Math.PI / 180)) / P.W * w;
                if (ci) {
                    var pyi = P.cy - P.f * Math.tan(ci.ang * Math.PI / 180)
                        / Math.cos(a * Math.PI / 180);
                    crestY = Math.max(0, Math.min(h, pyi / P.H * h));
                }
                // Ligne horizontale du viseur: Y du pointeur reprojete en
                // perspective (meme formule que la crete, avec vAng au lieu
                // de l'angle de crete). Sans ca le viseur n'a qu'un axe.
                if (vAng != null) {
                    crossY = (P.cy - P.f * Math.tan(vAng * Math.PI / 180)
                        / Math.cos(a * Math.PI / 180)) / P.H * h;
                }
            } else {
                var W0 = pm.W || pImg.naturalWidth || w;
                var PADd = (pm.PAD || 34) / W0 * w;
                var PWd = w - PADd;
                x = PADd + ((az - pm.azStart + 360) % 360) / pm.azSpan * PWd;
                if (ci && pm.topA != null && pm.botA != null) {
                    crestY = Math.max(0, Math.min(h,
                        (pm.topA - ci.ang) / (pm.topA - pm.botA) * h));
                }
                if (vAng != null && pm.topA != null && pm.botA != null) {
                    crossY = (pm.topA - vAng) / (pm.topA - pm.botA) * h;
                }
            }
            // Viseur en croix: ligne verticale (azimut) + ligne horizontale
            // (angle vertical), dans les deux modes panoramique et perspective.
            g.strokeStyle = 'rgba(192,57,43,0.85)'; g.lineWidth = 1.5;
            g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
            if (crossY != null) {
                crossY = Math.max(0, Math.min(h, crossY));
                g.strokeStyle = 'rgba(192,57,43,0.4)';
                g.beginPath(); g.moveTo(0, crossY); g.lineTo(w, crossY); g.stroke();
            }
            // Pastille + distance, colorees par profondeur. La distance est
            // celle du point SURVOLE (dist, ex: mini-carte) si fournie ;
            // sinon la crete a cet azimut.
            var dShown = (dist != null) ? dist: (ci ? ci.d : null);
            if (dShown != null) {
                var dy = (crestY != null) ? crestY: 14;
                g.beginPath(); g.arc(x, dy, 6, 0, 2 * Math.PI);
                g.fillStyle = _depthCol(dShown); g.fill();
                g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke();
                var txt = _distTxt(dShown);
                g.font = 'bold 12px Segoe UI';
                var tw = g.measureText(txt).width;
                var bx = Math.max(2, Math.min(w - tw - 10, x + 9));
                var by = Math.max(16, Math.min(h - 6, dy - 10));
                g.fillStyle = 'rgba(0,0,0,0.62)';
                g.fillRect(bx - 4, by - 13, tw + 8, 17);
                g.fillStyle = '#fff'; g.fillText(txt, bx, by);
            }
        }
        function drawMini(az, dist) {
            if (!mReady || !b) return;
            var w = mini.width, h = mini.height;
            var g = mini.getContext('2d');
            g.clearRect(0, 0, w, h); g.drawImage(mImg, 0, 0, w, h);
            function px(la, lo) {
                return [(lo - west) / (east - west) * w, (north - la) / (north - south) * h];
            }
            var o = px(res.lat, res.lon);
            if (az != null) {
                var ep = _vsDest(res.lat, res.lon, res.radiusM, az);
                var e2 = px(ep[0], ep[1]);
                g.strokeStyle = 'rgba(192,57,43,0.9)'; g.lineWidth = 1.5;
                g.beginPath(); g.moveTo(o[0], o[1]); g.lineTo(e2[0], e2[1]); g.stroke();
                var dd = (dist != null) ? dist: crestD(az);
                if (dd != null) {
                    var dp = _vsDest(res.lat, res.lon, Math.min(dd, res.radiusM), az);
                    var d2 = px(dp[0], dp[1]);
                    g.beginPath(); g.arc(d2[0], d2[1], 4, 0, 2 * Math.PI);
                    g.fillStyle = '#c0392b'; g.fill();
                    g.strokeStyle = '#fff'; g.lineWidth = 1.4; g.stroke();
                }
            }
            g.beginPath(); g.arc(o[0], o[1], 4, 0, 2 * Math.PI);
            g.fillStyle = '#1e8449'; g.fill();
            g.strokeStyle = '#fff'; g.lineWidth = 1.5; g.stroke();
        }
        function readout(az, dist, vAng) {
            if (az == null) { readEl.textContent = 'Survoler une vue pour se reperer sur l\'autre.'; return; }
            var card = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'][Math.round(((az % 360) / 45)) % 8];
            var s = 'Azimut ' + Math.round((az + 360) % 360) + '° (' + card + ')';
            var dd = (dist != null) ? dist: crestD(az);
            if (dd != null) s += ' · ' + (dd >= 1000 ? (dd / 1000).toFixed(1) + ' km' : Math.round(dd) + ' m');
            if (vAng != null) s += ' · ' + (vAng > 0 ? '+' : '') + vAng.toFixed(1) + '°';
            readEl.textContent = s;
        }
        function syncFromAz(az, dist, vAng) { drawPano(az, vAng, dist); drawMini(az, dist); readout(az, dist, vAng); }
        function evtXY(el, ev) {
            var r = el.getBoundingClientRect();
            var t = (ev.touches && ev.touches[0]) || ev;
            return [(t.clientX - r.left) / r.width, (t.clientY - r.top) / r.height];
        }
        function onPano(ev) {
            if (!pReady) return;
            // Mode agrandi panoramique: le panorama deborde en largeur et
            // defile (touch-action:pan-x). On laisse passer le glissement
            // tactile sans le capturer ; le viseur se pose au tap ou au
            // survol souris. Hors de ce cas, on capture le geste comme avant.
            var scrollMode = _vsEnlarged && _vsMode !== 'persp';
            if (scrollMode && ev.type === 'touchmove') return;
            if (ev.cancelable && !scrollMode) ev.preventDefault();
            var f = evtXY(pano, ev), fx = Math.max(0, Math.min(1, f[0])), fy = Math.max(0, Math.min(1, f[1]));
            if (_vsMode === 'persp' && res.perspMeta) {
                var P = res.perspMeta, R2D = 180 / Math.PI;
                var u = (fx * P.W - P.cx) / P.f;
                var aDeg = Math.atan(u) * R2D;             // azimut relatif
                var az = (P.cAz + aDeg + 360) % 360;
                var sy = fy * P.H;
                var vAng = Math.atan(((P.cy - sy) / P.f) * Math.cos(aDeg / R2D)) * R2D;
                syncFromAz(az, null, vAng);
                return;
            }
            var W0 = pm.W || pImg.naturalWidth || 1;
            var PADf = (pm.PAD || 34) / W0;
            var az2 = pm.azStart + (Math.max(0, fx - PADf) / Math.max(0.01, 1 - PADf)) * pm.azSpan;
            az2 = (az2 + 360) % 360;
            var vAng2 = (pm.topA != null && pm.botA != null) ? (pm.topA - fy * (pm.topA - pm.botA)) : null;
            syncFromAz(az2, null, vAng2);
        }
        function onMini(ev) {
            if (!mReady || !b) return;
            if (ev.cancelable) ev.preventDefault();
            var f = evtXY(mini, ev), fx = Math.max(0, Math.min(1, f[0])), fy = Math.max(0, Math.min(1, f[1]));
            var lo = west + fx * (east - west), la = north - fy * (north - south);
            var az = _vsBearing(res.lat, res.lon, la, lo);
            var dist = _vsDist(res.lat, res.lon, la, lo);
            syncFromAz(az, dist, null);
            // En mode Perspective: recentrer la vue sur l'azimut pointe
            // (immediat au clic/tap, leger differe au survol).
            if (_vsMode === 'persp' && _setPerspAz) {
                var imm = (ev.type === 'click' || ev.type === 'touchstart'
                    || ev.type === 'touchend');
                _setPerspAz(az, imm);
            }
        }
        // Dimensionnement des 2 canvas (recalcule a l'agrandissement aussi).
        function fitPano() {
            if (!pReady) return;
            var parent = pano.parentElement;
            var ar = pImg.naturalWidth / Math.max(1, pImg.naturalHeight);
            // Sur telephone, meme sans "Agrandir" : un panorama de 360 deg force a la largeur de
            // l'ecran ne fait qu'une cinquantaine de pixels de haut, les noms y sont illisibles
            // (2026-12-06). Il est donc rendu a une hauteur lisible et defile en largeur.
            var _etroit = window.innerWidth <= 768;
            if ((_vsEnlarged || _etroit) && _vsMode !== 'persp') {
                // Agrandi + panoramique: rendu a une HAUTEUR confortable, le
                // panorama deborde en largeur -> defilement horizontal. Sinon
                // un panorama large force a la largeur de l'ecran est ecrase
                // et illisible sur mobile.
                var ph = _vsEnlarged ? Math.max(180, Math.round(Math.min(
                    window.innerHeight * 0.40, 380))) : 170;
                var pw = Math.round(ph * ar);
                var capW = pImg.naturalWidth * 2;   // pas d'upscale au-dela de 2x
                if (pw > capW) { pw = capW; ph = Math.round(pw / ar); }
                pano.width = pw; pano.height = ph;
                pano.style.width = pw + 'px';
                pano.style.height = ph + 'px';
                pano.style.touchAction = 'pan-x';
                parent.style.overflowX = 'auto';
                parent.style.overflowY = 'hidden';
                parent.style.webkitOverflowScrolling = 'touch';
                // Centre le defilement sur le milieu du panorama a l'ouverture.
                parent.scrollLeft = Math.max(0, (pw - (parent.clientWidth || pw)) / 2);
            } else {
                // Normal, ou agrandi en perspective: ajuste a la largeur.
                var cap = _vsEnlarged ? pImg.naturalWidth * 2 : pImg.naturalWidth;
                var cw = Math.min(parent.clientWidth || 760, cap);
                pano.width = Math.max(200, Math.round(cw));
                pano.height = Math.round(pano.width / ar);
                pano.style.width = '100%';
                pano.style.height = '';
                pano.style.touchAction = 'none';
                parent.style.overflowX = '';
                parent.style.overflowY = '';
            }
            drawPano(null);
        }
        function fitMini() {
            if (!mReady) return;
            var maxD = _vsEnlarged
                ? Math.max(260, Math.round(Math.min(window.innerHeight * 0.6,
                    window.innerWidth * 0.42)))
                : 300;
            var ar = (east - west) / (north - south);
            var mw = ar >= 1 ? maxD: Math.round(maxD * ar);
            var mh = ar >= 1 ? Math.round(maxD / ar) : maxD;
            mini.width = mw; mini.height = mh;
            mini.style.width = mw + 'px'; mini.style.height = mh + 'px';
            drawMini(null);
        }
        function _vsSetEnlarged(on) {
            _vsEnlarged = !!on;
            var card = m.querySelector('#pwaVScard');
            var bb = m.querySelector('#pwaVSbig');
            if (card) {
                if (_vsEnlarged) {
                    card.style.maxWidth = '99vw'; card.style.maxHeight = '97vh';
                    card.style.width = '99vw'; card.style.height = '97vh';
                } else {
                    card.style.width = ''; card.style.height = '';
                    card.style.maxWidth = '96vw'; card.style.maxHeight = '92vh';
                }
            }
            if (bb) bb.textContent = _vsEnlarged ? 'Reduire' : 'Agrandir';
            // Laisser le layout se recalculer avant de redimensionner les canvas.
            setTimeout(function() { fitPano(); if (hasMini) fitMini(); }, 40);
        }
        pImg.onload = function() { pReady = true; fitPano(); };
        pImg.src = _curPanoURL();
        if (hasMini) {
            mImg.onload = function() { mReady = true; fitMini(); };
            mImg.src = res.planiURL;
            mini.addEventListener('mousemove', onMini);
            mini.addEventListener('click', onMini);
            mini.addEventListener('touchmove', onMini, { passive: false });
            mini.addEventListener('touchstart', onMini, { passive: false });
        }
        pano.addEventListener('mousemove', onPano);
        pano.addEventListener('touchmove', onPano, { passive: false });
        pano.addEventListener('touchstart', onPano, { passive: false });
        // (Re)charge l'image du mode courant (panoramique ou perspective)
        function reloadPano() {
            pReady = false;
            pImg.onload = function() { pReady = true; fitPano(); };
            pImg.src = _curPanoURL();
        }
        // Hook: rafraichir quand les sommets arrivent (asynchrone)
        // Etat de la reception, mis a jour a chaque arrivee : mes points, reperes (IGN), patrimoine.
        function majInfo() {
            var el = m.querySelector('#pwaVSinfo');
            if (!el) return;
            var vis = function(a) { return (a || []).filter(function(q) { return q.visible; }).length; };
            var t = [];
            t.push((res.targets ? res.targets.length : 0) + ' de mes points dans le rayon, ' + vis(res.targets) + ' visible' + (vis(res.targets) > 1 ? 's' : ''));
            if (res.peaksErr === true) t.push('repères indisponibles pour le moment');
            else if (!res.peaks) t.push('repères (sommets, cols, villages) : réception en cours…');
            else t.push(res.peaks.length + ' repère' + (res.peaks.length > 1 ? 's' : '') + ' reçu' + (res.peaks.length > 1 ? 's' : '') + ', ' + vis(res.peaks) + ' visible' + (vis(res.peaks) > 1 ? 's' : '')
                + (res.peaksEau === 'attente' ? ' (cours d\u2019eau en cours…)' : ''));
            if (res.patrimoine) t.push(res.patrimoine.length + ' patrimoine, ' + vis(res.patrimoine) + ' visible' + (vis(res.patrimoine) > 1 ? 's' : ''));
            else if (res.peaks) t.push('patrimoine : en cours…');
            el.textContent = t.join(' · ') + '. Seuls les visibles figurent sur la vue.';
            ['#pwaVScam', '#pwaVScamCal'].forEach(function(sel) {
                var bt = m.querySelector(sel);
                if (bt) bt.style.opacity = res._enCours ? '0.45' : '1';
            });
        }
        majInfo();
        res._setInfo = majInfo;
        res._setPano = function() { reloadPano(); majInfo(); };
        // Bascule Panoramique <-> Perspective
        var bCyl = m.querySelector('#pwaVSmCyl');
        var bPersp = m.querySelector('#pwaVSmPersp');
        function setMode(md) {
            if (md === 'persp' && !res.perspectiveURL) return;
            _vsMode = md;
            if (bCyl && bPersp) {
                var on = 'background:var(--prim,#8b4513);color:#fff;', off = 'background:#eceeec;color:#262330;';
                bCyl.style.cssText = 'border:none;border-radius:6px;padding:7px 12px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);' + (md === 'cyl' ? on: off);
                bPersp.style.cssText = 'border:none;border-radius:6px;padding:7px 12px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);' + (md === 'persp' ? on: off);
            }
            if (pctl) pctl.style.display = (md === 'persp' && canPersp) ? 'flex' : 'none';
            reloadPano();
        }
        // Controles perspective: pivoter (direction) + champ de vision.
        // Possible seulement si on peut re-rendre (res.rayProf present).
        var pctl = m.querySelector('#pwaVSpctl');
        var pazEl = m.querySelector('#pwaVSpaz'), pazv = m.querySelector('#pwaVSpazv');
        var pfovEl = m.querySelector('#pwaVSpfov');
        var canPersp = !!(res.rayProf && pctl);
        function _snapFov(h) {
            var opts = [60, 90, 120, 140], best = 90, bd = 1e9;
            opts.forEach(function(o) { var d = Math.abs(o - h); if (d < bd) { bd = d; best = o; } });
            return best;
        }
        if (canPersp) {
            var c0 = (res.perspMeta && res.perspMeta.cAz != null)
                ? Math.round(res.perspMeta.cAz)
                : (typeof res.perspAz === 'number' ? Math.round(res.perspAz) : 0);
            c0 = ((c0 % 360) + 360) % 360;
            pazEl.value = String(c0); pazv.textContent = String(c0);
            if (res.perspMeta && res.perspMeta.hfov) pfovEl.value = String(_snapFov(res.perspMeta.hfov));
            var rebuildPersp = function() {
                res.perspAz = parseInt(pazEl.value, 10) || 0;
                res.perspFov = parseInt(pfovEl.value, 10) || 90;
                res.perspectiveURL = _vsBuildPanoramaPerspective(res);
                reloadPano();
            };
            pazEl.oninput = function() { pazv.textContent = pazEl.value; };
            pazEl.onchange = rebuildPersp;
            pfovEl.onchange = rebuildPersp;
            // Permet a la mini-carte de piloter la direction (debounce si survol).
            _setPerspAz = function(az, immediate) {
                az = Math.round(((az % 360) + 360) % 360);
                pazEl.value = String(az); pazv.textContent = String(az);
                if (_perspTmr) { clearTimeout(_perspTmr); _perspTmr = null; }
                if (immediate) rebuildPersp();
                else _perspTmr = setTimeout(function() { _perspTmr = null; rebuildPersp(); }, 180);
            };
            function rotate(d) {
                var v = ((parseInt(pazEl.value, 10) || 0) + d + 360) % 360;
                pazEl.value = String(v); pazv.textContent = String(v); rebuildPersp();
            }
            var bL = m.querySelector('#pwaVSpazL'), bR = m.querySelector('#pwaVSpazR');
            if (bL) bL.onclick = function() { rotate(-15); };
            if (bR) bR.onclick = function() { rotate(15); };
        }
        if (bCyl) bCyl.onclick = function() { setMode('cyl'); };
        if (bPersp) bPersp.onclick = function() { setMode('persp'); };
    }

    // Couleur stable par vue (plusieurs vues distinguables sur la carte)
    function _vsViewColor(id) {
        var h = 0, s = String(id || '');
        for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
        return 'hsl(' + h + ',62%,42%)';
    }
    // Ajoute une vue sur la carte SANS retirer les autres (affichage multiple)
    function _vsAddToMap(v, focus) {
        var map = findLeafletMap();
        if (!map) return;
        if (_vsShownLayers[v.id]) {
            if (focus && v.bounds) { try { map.fitBounds(v.bounds, { padding: [20, 20] }); } catch(_e) {} }
            return;
        }
        var col = _vsViewColor(v.id);
        var g = L.layerGroup().addTo(map);
        if (v.planiURL && v.bounds) {
            // Meme opacite (0.85) ET rendu pixelise que _vsRenderPlani pour
            // qu'une vue revue soit representee exactement comme a sa creation.
            _vsInjectOverlayStyle();
            L.imageOverlay(v.planiURL, v.bounds, { opacity: v.planiOp || 0.85, interactive: false,
                className: v.planiOp ? 'pwa-vs-overlay2' : 'pwa-vs-overlay' }).addTo(g);
        }
        L.circleMarker([v.lat, v.lon], {
            radius: 6, color: '#fff', weight: 2, fillColor: col, fillOpacity: 1
        }).bindPopup('<b>' + escapeHtml(v.name || 'Vue') + '</b><br>Observation sol ~'
            + v.obsElev + ' m (+' + v.obsH + ' m)').addTo(g);
        (v.targets || []).forEach(function(t) {
            L.circleMarker([t.lat, t.lon], {
                radius: 5, weight: 2, color: '#fff',
                fillColor: t.visible ? '#1e8449' : '#7f8c8d', fillOpacity: 1
            }).bindPopup((t.name || 'Point') + '<br>' + (t.visible ? 'VISIBLE' : 'masque')
                + ' · ' + t.dist + ' m').addTo(g);
        });
        (v.peaks || []).forEach(function(p) {
            L.circleMarker([p.lat, p.lon], {
                radius: 4, weight: 2, color: '#fff',
                fillColor: _vsPeakDotCol(p), fillOpacity: 1
            }).bindPopup(_vsPeakGlyph(p.nature) + ' ' + escapeHtml(p.name) + (p.elev ? '<br>' + p.elev + ' m' : '')
                + '<br>' + (p.visible ? 'VISIBLE' : 'masque') + ' · '
                + Math.round(p.dist) + ' m').addTo(g);
        });
        (v.patrimoine || []).forEach(function(p) {
            L.marker([p.lat, p.lon], {
                icon: _vsDiamondIcon(p.visible ? '#e8458f' : '#cf8fb5')
            }).bindPopup('◆ ' + escapeHtml(p.name)
                + (p.nature ? '<br>' + escapeHtml(p.nature) : '')
                + '<br>' + (p.visible ? 'VISIBLE' : 'masque') + ' · '
                + Math.round(p.dist) + ' m').addTo(g);
        });
        _vsShownLayers[v.id] = g;
        if (focus && v.bounds) { try { map.fitBounds(v.bounds, { padding: [20, 20] }); } catch(_e) {} }
    }
    function _vsRemoveFromMap(id) {
        var map = findLeafletMap(), g = _vsShownLayers[id];
        if (g && map) { try { map.removeLayer(g); } catch(_e) {} }
        delete _vsShownLayers[id];
    }
    // Re-affiche une vue: l'ajoute sur la carte (sans masquer les autres) + panorama
    function _vsShowSaved(v) {
        _vsAddToMap(v, true);
        if (v.panoramaURL) _vsResultModal(v);
    }

    function _vsManager() {
        var m = document.createElement('div');
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:100065;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        m.innerHTML =
            '<div style="background:#fbfbfa;border-radius:10px;max-width:480px;width:100%;max-height:85vh;display:flex;flex-direction:column;padding:18px 20px;">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
            '<h2 style="margin:0;font-size:16px;color:#262330;">Vues enregistrees</h2>' +
            '<button id="pwaVMx" style="background:none;border:none;font-size:22px;cursor:pointer;color:#8a7f76;">&times;</button>' +
            '</div>' +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">' +
            '<button id="pwaVMnew" style="background:#262330;color:#fff;border:1px solid #262330;padding:9px 12px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Nouveau champ de visibilite</button>' +
            '<button id="pwaVMall" style="background:#fff;color:#262330;border:1px solid #aeb4b2;padding:9px 12px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Tout afficher</button>' +
            '<button id="pwaVMnone" style="background:#fff;color:#262330;border:1px solid #aeb4b2;padding:9px 12px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Tout masquer</button>' +
            '</div>' +
            '<div style="font-size:11px;color:#8a7f76;margin-bottom:8px;">Cocher « Sur la carte » pour superposer plusieurs vues simultanement.</div>' +
            '<div id="pwaVMlist" style="flex:1;overflow-y:auto;border:1px solid #e0e4e3;border-radius:6px;padding:6px;min-height:100px;max-height:52vh;font-size:13px;">Chargement...</div>' +
            '</div>';
        if (typeof L !== 'undefined' && L.DomEvent) { L.DomEvent.disableClickPropagation(m); L.DomEvent.disableScrollPropagation(m); }
        function close() { m.remove(); }
        m.querySelector('#pwaVMx').onclick = close;
        m.onclick = function(e) { if (e.target === m) close(); };
        m.querySelector('#pwaVMnew').onclick = function() { close(); _vsStart(); };
        var listEl = m.querySelector('#pwaVMlist');
        var curPid = (window.DRAWING_PROJET_ID || window.PROJET_ID || null);
        function refresh() {
            _vsDbAll().then(function(vs) {
                vs.sort(function(a, b) { return (b.date || 0) - (a.date || 0); });
                if (!vs.length) {
                    listEl.innerHTML = '<div style="color:#8a7f76;font-style:italic;padding:10px;text-align:center;">Aucune vue enregistree.</div>';
                    return;
                }
                listEl.innerHTML = vs.map(function(v) {
                    var nv = (v.targets || []).filter(function(t) { return t.visible; }).length;
                    var on = !!_vsShownLayers[v.id];
                    var col = _vsViewColor(v.id);
                    var otherProj = (v.projet_id != null && curPid != null
                        && String(v.projet_id) !== String(curPid));
                    return '<div style="border-bottom:1px solid #e0e4e3;padding:8px 6px;">' +
                        '<div style="display:flex;align-items:center;gap:6px;">' +
                        '<svg width="14" height="14" viewBox="0 0 20 20" style="flex:0 0 auto;"><path d="M10 19S3.5 11.6 3.5 7.6a6.5 6.5 0 0 1 13 0C16.5 11.6 10 19 10 19z" fill="' + col + '" stroke="#fff" stroke-width="1"/><circle cx="10" cy="7.6" r="2.3" fill="#fff"/></svg>' +
                        '<span style="font-weight:600;color:#262330;">' + escapeHtml(v.name || v.id) + '</span>' +
                        (otherProj ? '<span style="font-size:10px;color:#b06a2b;border:1px solid #e6cdb4;border-radius:4px;padding:0 4px;">autre projet</span>' : '') +
                        '</div>' +
                        '<div style="color:#8a7f76;font-size:11px;margin:2px 0 6px;">rayon ' + (v.radiusM / 1000)
                        + ' km · ' + (v.full ? '360 deg' : ('secteur ' + v.azW + ' deg')) + ' · '
                        + (v.targets ? v.targets.length: 0) + ' pts (' + nv + ' vis.)'
                        + ((v.peaks && v.peaks.length) ? ' · ' + v.peaks.length + ' sommets' : '')
                        + ' · ' + new Date(v.date).toLocaleDateString('fr-FR') + '</div>' +
                        '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
                        '<label style="display:inline-flex;align-items:center;gap:4px;font:600 11px var(--sans,Segoe UI,sans-serif);color:#262330;cursor:pointer;">' +
                        '<input type="checkbox" class="pwaVMon" data-id="' + v.id + '"' + (on ? ' checked' : '') + '> Sur la carte</label>' +
                        '<button class="pwaVMshow" data-id="' + v.id + '" style="background:#fff;color:#262330;border:1px solid #aeb4b2;border-radius:6px;padding:5px 9px;font:600 11px var(--sans,Segoe UI,sans-serif);cursor:pointer;">Revoir</button>' +
                        '<button class="pwaVMren" data-id="' + v.id + '" style="background:#fff;color:#262330;border:1px solid #aeb4b2;border-radius:6px;padding:5px 9px;font:600 11px var(--sans,Segoe UI,sans-serif);cursor:pointer;">Renommer</button>' +
                        '<button class="pwaVMdel" data-id="' + v.id + '" style="background:#fff;color:#c0392b;border:1px solid #e8c8c4;border-radius:6px;padding:5px 9px;font:600 11px var(--sans,Segoe UI,sans-serif);cursor:pointer;">Supprimer</button>' +
                        '</div></div>';
                }).join('');
                listEl.querySelectorAll('.pwaVMon').forEach(function(c) {
                    c.onchange = function() {
                        _vsDbGet(c.dataset.id).then(function(v) {
                            if (!v) return;
                            if (c.checked) _vsAddToMap(v, false); else _vsRemoveFromMap(v.id);
                        });
                    };
                });
                listEl.querySelectorAll('.pwaVMshow').forEach(function(b) {
                    b.onclick = function() { _vsDbGet(b.dataset.id).then(function(v) { if (v) { close(); _vsShowSaved(v); } }); };
                });
                listEl.querySelectorAll('.pwaVMren').forEach(function(b) {
                    b.onclick = function() {
                        _vsDbGet(b.dataset.id).then(function(v) {
                            if (!v) return;
                            var nn = prompt('Nom:', v.name);
                            if (nn && nn.trim()) { v.name = nn.trim(); _vsDbPut(v).then(refresh); }
                        });
                    };
                });
                listEl.querySelectorAll('.pwaVMdel').forEach(function(b) {
                    b.onclick = function() {
                        if (!confirm('Supprimer cette vue ?')) return;
                        _vsRemoveFromMap(b.dataset.id);
                        _vsDbDel(b.dataset.id).then(refresh);
                    };
                });
            });
        }
        m.querySelector('#pwaVMall').onclick = function() {
            _vsDbAll().then(function(vs) { vs.forEach(function(v) { _vsAddToMap(v, false); }); refresh(); });
        };
        m.querySelector('#pwaVMnone').onclick = function() {
            Object.keys(_vsShownLayers).forEach(_vsRemoveFromMap); refresh();
        };
        refresh();
    }

    function _vsClear() {
        var map = findLeafletMap();
        if (_vsLayer && map) { try { map.removeLayer(_vsLayer); } catch(_e) {} }
        _vsLayer = null;
        Object.keys(_vsShownLayers).forEach(_vsRemoveFromMap);
    }
    // INTERVISIBILITE entre les elements de la selection (2026-12-06). Pour chaque paire, le profil
    // du terrain entre les deux points est demande a l'IGN ; les deux points se voient si la ligne
    // tendue d'un oeil a l'autre (1,7 m au-dessus du sol aux deux bouts) passe au-dessus du relief,
    // courbure terrestre comprise. Sol nu : ni vegetation ni bati. Le resultat est symetrique.
    // Rien n'est ajoute a la carte sans demande : une fenetre "qui voit qui", et un bouton pour
    // tracer (puis effacer) un trait fin entre les paires qui se voient.
    var _ivLayer = null, IV_MAX = 15, IV_OEIL = 1.7;
    function _ivPoints() {
        var si = (typeof selectedItems !== 'undefined' && selectedItems) ? selectedItems : (window.selectedItems || []);
        var cfd = (typeof customFeaturesData !== 'undefined' && customFeaturesData) ? customFeaturesData : [];
        var out = [];
        si.forEach(function(it) {
            if (!it) return;
            var la = null, lo = null;
            if (it.isCustomFeature) {
                for (var i = 0; i < cfd.length; i++) {
                    if (cfd[i] && String(cfd[i].id) === String(it.customFeatureId)) {
                        var g = cfd[i].geometry;
                        if (g && g.type === 'Point') { la = g.coordinates[1]; lo = g.coordinates[0]; }
                        break;
                    }
                }
            }
            if (la == null && typeof it.lat === 'number' && typeof it.lon === 'number') { la = it.lat; lo = it.lon; }
            if (la == null && it.bounds) {
                try {
                    if (typeof it.bounds.getCenter === 'function') { var c = it.bounds.getCenter(); la = c.lat; lo = c.lng; }
                    else if (it.bounds.length === 2) { la = (it.bounds[0][0] + it.bounds[1][0]) / 2; lo = (it.bounds[0][1] + it.bounds[1][1]) / 2; }
                } catch(_e) {}
            }
            la = parseFloat(la); lo = parseFloat(lo);
            if (isFinite(la) && isFinite(lo)) out.push({ nom: String(it.nom || 'Sans nom'), lat: la, lon: lo });
        });
        return out;
    }
    function _ivStart() {
        if ((typeof isAppOffline === 'function') && isAppOffline()) { showToast('Intervisibilité : connexion requise (altimétrie IGN).', 5000); return; }
        var pts = _ivPoints();
        if (pts.length < 2) { showToast('Intervisibilité : sélectionner au moins deux éléments.', 5000); return; }
        if (pts.length > IV_MAX) { showToast('Intervisibilité : ' + IV_MAX + ' éléments au plus (' + pts.length + ' sélectionnés).', 6000); return; }
        // echantillons de chaque paire : un point tous les 30 m environ, 12 a 160 par paire
        var paires = [], dem = pts.map(function(q) { return [q.lat, q.lon]; });
        for (var i = 0; i < pts.length; i++) for (var j = i + 1; j < pts.length; j++) {
            var d = _vsDist(pts[i].lat, pts[i].lon, pts[j].lat, pts[j].lon);
            var nb = Math.max(12, Math.min(160, Math.round(d / 30)));
            var deb = dem.length;
            for (var k = 1; k < nb; k++) {
                var t = k / nb;
                dem.push([pts[i].lat + (pts[j].lat - pts[i].lat) * t, pts[i].lon + (pts[j].lon - pts[i].lon) * t]);
            }
            paires.push({ a: i, b: j, d: d, nb: nb, deb: deb });
        }
        _vsProgShow('Intervisibilité : altimétrie 0 / ' + dem.length + '...');
        _vsFetchElev(dem, function(done, tot) { _vsProgSet('Intervisibilité : altimétrie ' + done + ' / ' + tot + '...'); })
            .then(function(el) {
                _vsProgHide();
                var manq = {};
                (el._manq || []).forEach(function(m) { manq[m] = 1; });
                var voit = pts.map(function() { return []; }), sansAlt = [];
                pts.forEach(function(q, qi) { if (manq[qi]) sansAlt.push(q.nom); });
                paires.forEach(function(pr) {
                    if (manq[pr.a] || manq[pr.b]) { pr.vu = null; return; }
                    var za = el[pr.a] + IV_OEIL, zb = el[pr.b] + IV_OEIL, vu = true, marge = 1e9;
                    for (var k = 1; k < pr.nb; k++) {
                        var t = k / pr.nb, x = pr.d * t;
                        // renflement de la Terre entre les deux points, refraction comprise
                        var bosse = (1 - VS_K) * x * (pr.d - x) / (2 * VS_R);
                        var libre = (za + (zb - za) * t) - (el[pr.deb + k - 1] + bosse);
                        if (libre < marge) marge = libre;
                        if (libre < 0) { vu = false; }
                    }
                    pr.vu = vu; pr.marge = marge;
                    if (vu) { voit[pr.a].push(pr.b); voit[pr.b].push(pr.a); }
                });
                _ivFenetre(pts, paires, voit, sansAlt);
            }).catch(function(err) {
                _vsProgHide();
                showToast('Intervisibilité : échec du calcul (' + (err && err.message ? err.message : 'erreur réseau') + ').', 6000);
            });
    }
    function _ivFenetre(pts, paires, voit, sansAlt) {
        var m = document.createElement('div');
        m.id = 'pwaIvFen';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:100065;'
            + 'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl : document.body).appendChild(m);
        var nbVu = paires.filter(function(p) { return p.vu === true; }).length;
        var nbCalc = paires.filter(function(p) { return p.vu !== null; }).length;
        var h = '<div style="' + _FEN.boite + 'max-width:440px;max-height:86vh;display:flex;flex-direction:column;">'
            + '<h2 style="' + _FEN.titre + 'margin:0 0 4px;">Intervisibilité</h2>'
            + '<div style="font:400 12px/1.5 var(--sans,Segoe UI,sans-serif);color:#8a7f76;margin-bottom:10px;">'
            + nbVu + ' paire' + (nbVu > 1 ? 's' : '') + ' en vue directe sur ' + nbCalc
            + ' · œil à ' + String(IV_OEIL).replace('.', ',') + ' m aux deux bouts, sol nu</div>'
            + '<div style="overflow-y:auto;flex:1;border-top:1px solid #e0e4e3;">';
        pts.forEach(function(q, i) {
            var noms = voit[i].map(function(j) { return escapeHtml(pts[j].nom); });
            h += '<div style="padding:9px 0;border-bottom:1px solid #e0e4e3;">'
                + '<div style="font:600 13px/1.35 var(--sans,Segoe UI,sans-serif);color:#262330;">' + escapeHtml(q.nom)
                + ' <span style="font-weight:400;color:#8a7f76;">voit ' + voit[i].length + ' sur ' + (pts.length - 1) + '</span></div>'
                + '<div style="font:400 12px/1.45 var(--sans,Segoe UI,sans-serif);color:' + (noms.length ? '#262330' : '#8a7f76') + ';margin-top:2px;">'
                + (noms.length ? noms.join(', ') : 'aucun autre élément de la sélection') + '</div></div>';
        });
        h += '</div>';
        if (sansAlt.length) {
            h += '<div style="font:400 12px/1.45 var(--sans,Segoe UI,sans-serif);color:#8a7f76;margin-top:8px;">Sans altitude IGN, non calculé : '
                + sansAlt.map(escapeHtml).join(', ') + '</div>';
        }
        h += '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;flex-wrap:wrap;">'
            + '<button id="pwaIvTrace" style="' + _FEN.bouton + 'width:auto;display:inline-block;padding:8px 14px;">'
            + (_ivLayer ? 'Effacer les traits' : 'Tracer sur la carte') + '</button>'
            + '<button id="pwaIvX" style="' + _FEN.bouton + 'width:auto;display:inline-block;padding:8px 14px;">Fermer</button></div></div>';
        m.innerHTML = h;
        if (typeof L !== 'undefined' && L.DomEvent) { L.DomEvent.disableClickPropagation(m); L.DomEvent.disableScrollPropagation(m); }
        m.onclick = function(e) { if (e.target === m) m.remove(); };
        m.querySelector('#pwaIvX').onclick = function() { m.remove(); };
        m.querySelector('#pwaIvTrace').onclick = function() {
            var map = findLeafletMap();
            if (!map) return;
            if (_ivLayer) { _ivClear(); this.textContent = 'Tracer sur la carte'; return; }
            _ivLayer = L.layerGroup().addTo(map);
            var ll = [];
            paires.forEach(function(pr) {
                if (pr.vu !== true) return;
                var a = pts[pr.a], b = pts[pr.b];
                L.polyline([[a.lat, a.lon], [b.lat, b.lon]], { color: '#fff', weight: 4, opacity: 0.75, interactive: false }).addTo(_ivLayer);
                L.polyline([[a.lat, a.lon], [b.lat, b.lon]], { color: '#262330', weight: 1.6, opacity: 0.95, interactive: false }).addTo(_ivLayer);
                ll.push([a.lat, a.lon], [b.lat, b.lon]);
            });
            if (!ll.length) { _ivClear(); showToast('Aucune paire en vue directe : rien à tracer.', 4000); return; }
            m.remove();
            try { map.fitBounds(ll, { padding: [40, 40] }); } catch(_e) {}
            showToast('Traits d\'intervisibilité tracés. Le bouton Intervisibilité permet de les effacer.', 5000);
        };
    }
    function _ivClear() {
        var map = findLeafletMap();
        if (_ivLayer && map) { try { map.removeLayer(_ivLayer); } catch(_e) {} }
        _ivLayer = null;
    }
    window._pwaIntervis = function() {
        // des traits deja traces : le bouton les efface d'abord
        if (_ivLayer) { _ivClear(); showToast('Traits d\'intervisibilité effacés.', 3000); return; }
        _ivStart();
    };
    window._pwaViewshed = _vsStart;
    window._pwaViewshedSaved = _vsManager;
    window._pwaViewshedClear = _vsClear;

    // Refresh badge si on entre/sort du fullscreen (re-parenter au bon contexte)
    document.addEventListener('fullscreenchange', function() {
        var b = document.getElementById('pwaStatusBadge');
        if (b) { b.remove(); }
        var pb = document.getElementById('pwaPosBtn');
        if (pb) { pb.remove(); }
        var pm = document.getElementById('pwaPosMenu');
        if (pm) { pm.remove(); }
        setTimeout(updateStatusBadge, 100);
    });

    function updateStatusBadge() {
        var b = ensureBadge();
        _ensurePosBtn();
        var online = !isAppOffline();
        var forced = isForcedOffline();
        b.style.color = online ? '#2e7d32' : '#c62828';
        var dotColor = online ? '#43a047' : (forced ? '#9b59b6' : '#e53935');
        // Pastille de couleur retiree (demande du 2026-12-04) : l'etat se lit dans le
        // libelle et sa couleur. Forme arrondie, libelle et bouton actualiser conserves.
        var dot = '';
        var label = online ? 'En ligne' : (forced ? 'Hors ligne (test)' : 'Hors ligne');
        // Petit bouton icone "actualiser" a droite du statut, separe par un trait.
        // stopPropagation au click pour ne PAS ouvrir le menu hors-ligne.
        var reloadBtn =
            '<span style="width:1px;height:14px;background:#ddd;margin:0 2px;flex:none;"></span>' +
            '<button id="pwaReloadBtn" title="Actualiser la page" ' +
            'style="display:flex;align-items:center;justify-content:center;' +
            'width:22px;height:22px;padding:0;border:none;border-radius:50%;flex:none;' +
            'background:transparent;color:' + (online ? '#2e7d32' : '#c62828') + ';' +
            'cursor:pointer;-webkit-tap-highlight-color:transparent;">' +
            '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">' +
            '<path d="M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>' +
            '</svg></button>';
        b.innerHTML = dot + '<span>' + label + '</span> <span id="pwaQueueCount"></span>' + reloadBtn;
        var rb = document.getElementById('pwaReloadBtn');
        if (rb) {
            rb.onclick = function(e) {
                e.stopPropagation();
                e.preventDefault();
                location.reload();
            };
            // Empecher aussi le mousedown/touchstart de remonter au badge
            rb.addEventListener('mousedown', function(e) { e.stopPropagation(); });
            rb.addEventListener('touchstart', function(e) { e.stopPropagation(); }, { passive: true });
        }
        updateQueueBadge();
    }

    function updateQueueBadge() {
        var span = document.getElementById('pwaQueueCount');
        if (!span) return;
        dbAll().then(function(items) {
            if (items.length > 0) {
                span.style.cssText = 'background:#ff7043;color:#fff;padding:1px 6px;border-radius:8px;font-size:10px;';
                span.textContent = '• ' + items.length + ' en attente';
            } else {
                span.textContent = '';
            }
        });
    }

    // ===== Modal menu offline =====
    function openOfflineMenu() {
        var existing = document.getElementById('pwaMenuModal');
        if (existing) { existing.remove(); return; }
        var m = document.createElement('div');
        m.id = 'pwaMenuModal';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10500;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        // Memes styles que la fenetre Position (_FEN) : plus de bouton mis en avant par un fond orange.
        var btnPrimary = _FEN.bouton;
        var btnSecondary = _FEN.bouton;
        var btnAccent = _FEN.bouton;
        var btnDanger = _FEN.danger;
        // mode test hors-ligne en cours : le bouton est marque actif
        var btnTest = isForcedOffline() ? _FEN.actif : _FEN.bouton;
        var sectionTitle = _FEN.rubrique;

        m.innerHTML =
            '<div style="' + _FEN.boite + '">' +

            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">' +
            '<h2 style="' + _FEN.titre + '">Mode hors-ligne</h2>' +
            '<button id="pwaMClose" style="' + _FEN.fermer + '">&times;</button>' +
            '</div>' +

            '<div id="pwaMStats" style="' + _FEN.info + '">Chargement des statistiques...</div>' +

            // Section: INSTALLATION
            '<div style="' + sectionTitle + '">Installation</div>' +
            '<div style="display:flex;flex-direction:column;gap:6px;">' +
            '<button id="pwaMInstall" style="' + btnPrimary + '">Installer cette carte sur l\'\u00E9cran d\'accueil</button>' +
            '</div>' +

            // Section: HORS-LIGNE
            '<div style="' + sectionTitle + '">Donn\u00E9es hors-ligne</div>' +
            '<div style="display:flex;flex-direction:column;gap:6px;">' +
            '<button id="pwaMPrecache" style="' + btnPrimary + '">Pr\u00E9-charger ou ajuster une zone</button>' +
            '<button id="pwaMShowZone" style="' + btnSecondary + '">' +
                (isPrecachedZoneVisible() ? 'Masquer la zone hors-ligne sur la carte' :
                 (getStoredZone() ? 'Afficher la zone hors-ligne sur la carte' : 'Aucune zone hors-ligne enregistr\u00E9e')) +
            '</button>' +
            '<button id="pwaMClear" style="' + btnSecondary + '">Consulter / g\u00E9rer le cache hors-ligne</button>' +
            '</div>' +

            // Position & parcours: regroupes dans la fenetre du bouton Position
            // (flottant, au-dessus du badge). Plus de doublon dans ce menu.

            // Section : SYNCHRONISATION
            '<div style="' + sectionTitle + '">Synchronisation</div>' +
            '<div style="display:flex;flex-direction:column;gap:6px;">' +
            '<button id="pwaMQueue" style="' + btnAccent + '">Voir les modifications en attente</button>' +
            '<button id="pwaMReplay" style="' + btnSecondary + '">Forcer la synchronisation</button>' +
            '<button id="pwaMSimOffline" style="' + btnTest + '">' +
                (isForcedOffline() ? 'Quitter le mode test hors-ligne' : 'Activer le mode test hors-ligne') +
            '</button>' +
            '</div>' +

            // Section: MAINTENANCE
            '<div style="' + sectionTitle + '">Maintenance</div>' +
            '<div style="display:flex;flex-direction:column;gap:6px;">' +
            '<button id="pwaMReload" style="' + btnSecondary + '">Actualiser la page</button>' +
            '<button id="pwaMUpdate" style="' + btnSecondary + '">Forcer la mise \u00E0 jour PWA</button>' +
            '</div>' +

            '</div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }
        document.getElementById('pwaMClose').onclick = function() { m.remove(); };
        m.onclick = function(e) { if (e.target === m) m.remove(); };

        // Stats
        getCacheStats().then(function(s) {
            var statsEl = document.getElementById('pwaMStats');
            if (!statsEl) return;
            if (!s) { statsEl.textContent = 'Service Worker non actif. Recharger la page en HTTPS.'; return; }
            // Une seule ligne utile : ce qui est disponible sans reseau. Le detail technique (version du
            // cache, appels API, pages) reste dans "Consulter / gerer le cache hors-ligne".
            var nbT = (parseInt(s.tiles, 10) || 0) + (parseInt(s.context, 10) || 0);
            var nbP = parseInt(s.photos, 10) || 0;
            statsEl.textContent = nbT
                ? ('Disponible hors ligne : fond de carte (' + nbT.toLocaleString('fr-FR') + ' tuiles)' + (nbP ? ' et ' + nbP + ' photo' + (nbP > 1 ? 's' : '') : '') + '.')
                : 'Aucun fond de carte enregistré pour l’usage hors ligne.';
            // taille occupee sur l'appareil (toutes donnees de la carte : tuiles, photos, pages)
            try {
                if (navigator.storage && navigator.storage.estimate) {
                    navigator.storage.estimate().then(function(e) {
                        if (!e || !e.usage || !document.getElementById('pwaMStats')) return;
                        var mo = e.usage / 1048576;
                        var txt = mo >= 1024 ? (mo / 1024).toFixed(1).replace('.', ',') + ' Go' : Math.round(mo) + ' Mo';
                        statsEl.textContent += ' Espace occupé sur l’appareil : ' + txt + '.';
                    }).catch(function() {});
                }
            } catch(_e) {}
        });

        document.getElementById('pwaMInstall').onclick = function() { m.remove(); openInstallFlow(); };
        document.getElementById('pwaMPrecache').onclick = function() { m.remove(); openPrecacheModal(); };
        document.getElementById('pwaMShowZone').onclick = function() {
            m.remove();
            if (isPrecachedZoneVisible()) {
                hidePrecachedZoneOnMap();
                _setZoneHidden(true);  // memorise: ne plus afficher au reload
                showToast('Zone hors-ligne masquee (ne reapparaitra plus au rechargement).');
            } else if (getStoredZone()) {
                _setZoneHidden(false);  // memorise: reafficher au reload
                showPrecachedZoneOnMap(false);
                showToast('Zone hors-ligne affichee. Restera visible au rechargement (en ligne et hors-ligne).', 5000);
            } else {
                showToast('Aucune zone pre-cachee. Utilise "Pre-charger une zone" d\'abord.');
            }
        };
        document.getElementById('pwaMQueue').onclick = function() { m.remove(); openQueueDetailsModal(); };
        document.getElementById('pwaMReplay').onclick = function() {
            if (isAppOffline()) { showToast('Pas de connexion reseau (ou mode test active)'); return; }
            replayQueue().then(function() { showToast('Synchro terminee'); m.remove(); });
        };
        document.getElementById('pwaMSimOffline').onclick = function() {
            var newState = !isForcedOffline();
            setForcedOffline(newState);
            updateStatusBadge();
            m.remove();
            showToast(newState
                ? 'Mode test hors ligne activé. Les modifications sont mises en attente.'
                : 'Mode test désactivé. Retour au mode normal.', 5000);
            // Si on revient en ligne et qu'il y a des items en queue, replay auto
            if (!newState && navigator.onLine) setTimeout(autoReplay, 500);
        };
        document.getElementById('pwaMReload').onclick = function() {
            m.remove();
            location.reload();
        };
        document.getElementById('pwaMUpdate').onclick = function() {
            if (!confirm('Forcer une mise à jour ? Le cache et le Service Worker seront supprimés, puis la page rechargée avec la dernière version. Une connexion sera nécessaire au prochain démarrage.')) return;
            m.remove();
            // 1. Desinstaller tous les SW
            var swPromise = navigator.serviceWorker && navigator.serviceWorker.getRegistrations
                ? navigator.serviceWorker.getRegistrations().then(function(regs) {
                    return Promise.all(regs.map(function(r) { return r.unregister(); }));
                  })
                : Promise.resolve();
            // 2. Vider les caches SAUF le contexte Corse installe (cher a
            //    retelecharger) : une MAJ PWA rafraichit le code, pas les
            //    donnees hors-ligne de l'utilisateur.
            var cachePromise = 'caches' in window
                ? caches.keys().then(function(keys) {
                    return Promise.all(keys
                        .filter(function(k) { return k !== 'corse-context'; })
                        .map(function(k) { return caches.delete(k); }));
                  })
                : Promise.resolve();
            Promise.all([swPromise, cachePromise]).then(function() {
                // flag contexte Corse CONSERVE (le cache CTX n'a pas ete vide)
                showToast('Mise a jour: rechargement (contexte Corse conserve)...');
                setTimeout(function() { location.reload(true); }, 800);
            });
        };
        document.getElementById('pwaMClear').onclick = function() {
            m.remove();
            openCacheManageModal();  // choix selectif par DL lance
        };
    }

    // ===== Helpers: selection par commune (Corse 2A/2B) =====
    // Source : geo.api.gouv.fr (API publique gratuite, contours officiels IGN).
    // Liste des ~360 communes 2A/2B mise en cache localStorage 30j.
    var _communesCorseCache = null;
    function loadCommunesCorse() {
        if (_communesCorseCache && _communesCorseCache.length > 0) {
            return Promise.resolve(_communesCorseCache);
        }
        // Cache localStorage (uniquement si non vide, sinon ignore et re-fetch)
        try {
            var stored = localStorage.getItem('pwaCommunesCorse');
            if (stored) {
                var parsed = JSON.parse(stored);
                if (parsed.ts && parsed.data && parsed.data.length > 0
                        && (Date.now() - parsed.ts < 30 * 24 * 3600 * 1000)) {
                    _communesCorseCache = parsed.data;
                    return Promise.resolve(parsed.data);
                }
            }
        } catch(_e) {}
        // L'API geo.api.gouv.fr ne supporte PAS codeDepartement=2A,2B (renvoie []).
        // On doit fetch les 2 departements separement puis fusionner.
        var url2A = 'https://geo.api.gouv.fr/communes?codeDepartement=2A&fields=code,nom,centre&format=json';
        var url2B = 'https://geo.api.gouv.fr/communes?codeDepartement=2B&fields=code,nom,centre&format=json';
        function fetchDep(u) {
            return fetch(u)
                .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status + ' (' + u + ')'); return r.json(); });
        }
        return Promise.all([fetchDep(url2A), fetchDep(url2B)]).then(function(parts) {
            var data = (parts[0] || []).concat(parts[1] || []);
            if (data.length === 0) throw new Error('Liste vide (API en panne ?)');
            data.sort(function(a, b) { return a.nom.localeCompare(b.nom, 'fr', { sensitivity: 'base' }); });
            _communesCorseCache = data;
            try { localStorage.setItem('pwaCommunesCorse', JSON.stringify({ ts: Date.now(), data: data })); } catch(_e) {}
            return data;
        });
    }

    function fetchCommuneContour(code) {
        return fetch('https://geo.api.gouv.fr/communes/' + code + '?geometry=contour&format=geojson')
            .then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
    }

    // Normalise un texte pour la recherche (sans accents, lowercase)
    function _normalize(s) {
        return (s || '').toString().toLowerCase()
            .normalize('NFD').replace(/[̀-ͯ]/g, '');
    }

    // Convertit un GeoJSON Polygon/MultiPolygon en tableau de polygones [lat,lng][][]
    function geoJsonToLatLngs(geom) {
        if (!geom) return [];
        var polys = [];
        function ringToLatLngs(ring) {
            return ring.map(function(c) { return [c[1], c[0]]; });  // GeoJSON = [lng,lat]
        }
        if (geom.type === 'Polygon') {
            polys.push(geom.coordinates.map(ringToLatLngs));
        } else if (geom.type === 'MultiPolygon') {
            geom.coordinates.forEach(function(poly) {
                polys.push(poly.map(ringToLatLngs));
            });
        }
        return polys;
    }

    // Modal de selection des communes corses (recherche + checkboxes).
    // Au clic sur "Valider", fetch les contours, calcule la bbox combinee,
    // puis ouvre openPrecacheModal avec ces bounds + memorise les polygones.
    function openCommuneSelector(map) {
        var m = document.createElement('div');
        m.id = 'pwaCommuneModal';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10500;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);

        m.innerHTML =
            '<div style="background:#fff;border-radius:10px;max-width:480px;width:100%;max-height:90vh;display:flex;flex-direction:column;padding:20px 24px;">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
            '<h2 style="margin:0;font-size:17px;color:var(--ink2,#5a3a1a);">Selection par commune</h2>' +
            '<button id="pwaCCancel" style="background:none;border:none;font-size:22px;cursor:pointer;color:var(--ink3,#8b7355);">&times;</button>' +
            '</div>' +
            '<input id="pwaCSearch" type="search" placeholder="Rechercher une commune" style="width:100%;padding:8px 10px;border:1px solid #ccc;border-radius:6px;font-size:13px;margin-bottom:10px;box-sizing:border-box;">' +
            '<div id="pwaCStatus" style="font-size:11px;color:#999;margin-bottom:6px;">Chargement...</div>' +
            '<div id="pwaCList" style="flex:1;overflow-y:auto;border:1px solid var(--tagbg,#f0ebe3);border-radius:6px;padding:6px;min-height:200px;max-height:50vh;font-size:13px;"></div>' +
            '<div id="pwaCSelected" style="font-size:11px;color:var(--ink2,#5a3a1a);margin-top:8px;min-height:18px;"></div>' +
            '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px;">' +
            '<button id="pwaCCancel2" style="background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;">Annuler</button>' +
            '<button id="pwaCValidate" style="background:var(--prim,#8b4513);color:#fff;border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;" disabled>Valider</button>' +
            '</div>' +
            '</div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }

        var selectedCodes = {};
        var listEl = m.querySelector('#pwaCList');
        var searchEl = m.querySelector('#pwaCSearch');
        var statusEl = m.querySelector('#pwaCStatus');
        var selEl = m.querySelector('#pwaCSelected');
        var validateBtn = m.querySelector('#pwaCValidate');
        var allCommunes = [];

        function renderList(filter) {
            var q = _normalize(filter);
            var items = q ? allCommunes.filter(function(c) {
                return _normalize(c.nom).indexOf(q) !== -1 || c.code.toLowerCase().indexOf(q) !== -1;
            }) : allCommunes;
            if (items.length === 0) {
                listEl.innerHTML = '<div style="color:#999;font-style:italic;padding:8px;text-align:center;">Aucun resultat.</div>';
                return;
            }
            var MAX = 200;  // limite affichage pour perf
            var slice = items.slice(0, MAX);
            listEl.innerHTML = slice.map(function(c) {
                var checked = selectedCodes[c.code] ? ' checked' : '';
                return '<label style="display:flex;align-items:center;gap:8px;padding:4px 6px;cursor:pointer;border-radius:3px;" onmouseover="this.style.background=\'#faf7f2\'" onmouseout="this.style.background=\'transparent\'">' +
                    '<input type="checkbox" class="pwaCCb" data-code="' + c.code + '"' + checked + '>' +
                    '<span style="flex:1;">' + escapeHtml(c.nom) + '</span>' +
                    '<span style="color:#999;font-size:10px;font-family:monospace;">' + c.code + '</span>' +
                    '</label>';
            }).join('') + (items.length > MAX
                ? '<div style="color:#999;font-style:italic;font-size:11px;padding:6px;text-align:center;">... et ' + (items.length - MAX) + ' autres. Affine la recherche.</div>'
                : '');
            listEl.querySelectorAll('input.pwaCCb').forEach(function(cb) {
                cb.onchange = function() {
                    if (cb.checked) selectedCodes[cb.dataset.code] = true;
                    else delete selectedCodes[cb.dataset.code];
                    refreshSelected();
                };
            });
        }
        function refreshSelected() {
            var codes = Object.keys(selectedCodes);
            var n = codes.length;
            validateBtn.disabled = (n === 0);
            if (n === 0) {
                selEl.textContent = '';
                return;
            }
            var names = codes.map(function(code) {
                var c = allCommunes.find(function(x) { return x.code === code; });
                return c ? c.nom: code;
            });
            selEl.innerHTML = '<strong>' + n + ' commune' + (n > 1 ? 's' : '') + ' :</strong> ' + escapeHtml(names.slice(0, 5).join(', ')) + (n > 5 ? ' + ' + (n - 5) + ' autre(s)' : '');
        }

        loadCommunesCorse().then(function(data) {
            allCommunes = data;
            statusEl.textContent = data.length + ' communes (2A + 2B)';
            renderList('');
        }).catch(function(err) {
            statusEl.style.color = '#c0392b';
            statusEl.textContent = 'Erreur de chargement: ' + err.message + '. Re-essaye plus tard.';
            listEl.innerHTML = '<div style="color:#c0392b;padding:8px;text-align:center;">Reseau requis pour charger la liste des communes.</div>';
        });

        var searchTimer = null;
        searchEl.oninput = function() {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(function() { renderList(searchEl.value); }, 120);
        };

        function close() { m.remove(); }
        m.querySelector('#pwaCCancel').onclick = close;
        m.querySelector('#pwaCCancel2').onclick = function() {
            close();
            openPrecacheModal();
        };
        m.onclick = function(e) { if (e.target === m) close(); };

        validateBtn.onclick = function() {
            var codes = Object.keys(selectedCodes);
            if (codes.length === 0) return;
            validateBtn.disabled = true;
            validateBtn.textContent = 'Chargement contours...';
            statusEl.style.color = '#5a3a1a';
            statusEl.textContent = 'Telechargement des contours (' + codes.length + ')...';

            Promise.all(codes.map(function(c) {
                return fetchCommuneContour(c).catch(function(e) {
                    console.warn('[PWA] Contour ' + c + ' echoue:', e);
                    return null;
                });
            })).then(function(features) {
                var valid = features.filter(function(f) { return f && f.geometry; });
                if (valid.length === 0) {
                    statusEl.style.color = '#c0392b';
                    statusEl.textContent = 'Aucun contour recupere. Re-essaye plus tard.';
                    validateBtn.disabled = false;
                    validateBtn.textContent = 'Valider';
                    return;
                }
                // Calculer bbox globale
                var minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
                var allPolys = [];
                valid.forEach(function(feat) {
                    var polys = geoJsonToLatLngs(feat.geometry);
                    allPolys.push({
                        code: feat.properties && feat.properties.code,
                        nom: feat.properties && feat.properties.nom,
                        polygons: polys
                    });
                    polys.forEach(function(poly) {
                        poly.forEach(function(ring) {
                            ring.forEach(function(pt) {
                                if (pt[0] < minLat) minLat = pt[0];
                                if (pt[0] > maxLat) maxLat = pt[0];
                                if (pt[1] < minLng) minLng = pt[1];
                                if (pt[1] > maxLng) maxLng = pt[1];
                            });
                        });
                    });
                });
                var bounds = L.latLngBounds([minLat, minLng], [maxLat, maxLng]);
                close();
                // Memoriser les polygones pour la visualisation
                _pendingCommunePolys = allPolys;
                openPrecacheModal(bounds);
            });
        };
    }

    // Polygones temporaires des communes choisies, utilises par openPrecacheModal
    // pour les afficher sur la carte (et eventuellement les stocker avec la zone).
    var _pendingCommunePolys = null;

    // ===== Modal pre-cache zone =====
    // bounds par defaut = zone visible courante. L'utilisateur peut basculer
    // sur "Dessiner manuellement" pour tracer un rectangle libre sur la carte,
    // ou sur "Selectionner une commune" pour piocher dans la liste 2A/2B.
    function openPrecacheModal(customBounds) {
        var map = findLeafletMap();
        if (!map) { alert('Carte non detectee.'); return; }
        var existingZone = getStoredZone();
        var bounds = customBounds || (existingZone ? L.latLngBounds(existingZone.bounds[0], existingZone.bounds[1]) : map.getBounds());
        var isCustom = !!customBounds;
        var curZoom = map.getZoom();
        // zoom le plus fin servi en ligne par les fonds de carte (plafonne a 19)
        var hdMax = 0;
        try {
            map.eachLayer(function(l) {
                if (!(l instanceof L.TileLayer) || !l.options) return;
                var sm = (l.options._pwaServerMax != null) ? l.options._pwaServerMax : (l.options.maxNativeZoom != null ? l.options.maxNativeZoom : l.options.maxZoom);
                if (typeof sm === 'number' && sm > hdMax) hdMax = sm;
            });
        } catch(_e) {}
        hdMax = Math.max(17, Math.min(19, hdMax || 19));
        // Defaults: si une zone existe deja, repartir de ses zooms ; sinon
        // valeurs par defaut min 14 / max 18.
        var minZ = existingZone ? existingZone.zmin: 14;
        var maxZ = existingZone ? existingZone.zmax: 18;
        // Afficher la zone existante sur la carte en arriere-plan pendant qu'on
        // ajuste, pour faciliter l'ajustement visuel.
        if (existingZone && !customBounds) showPrecachedZoneOnMap(true);

        var m = document.createElement('div');
        m.id = 'pwaPrecacheModal';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10500;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);

        var allLayers = listAvailableLayers(map);
        var allProjects = listAvailableProjects();
        // Si le contexte Corse a deja ete telecharge a l'installation, ne pas
        // le reproposer (les tuiles 8-10 sont communes a toutes les cartes du
        // meme domaine, donc deja en cache).
        var corseLvl = _getCorseContextLevel();

        var layersHtml = allLayers.length === 0
            ? '<div style="font-size:11px;color:#999;font-style:italic;">Aucune couche detectee</div>'
            : allLayers.map(function(L) {
                return '<label style="display:flex;align-items:center;gap:8px;padding:3px 0;cursor:pointer;font-size:12px;">' +
                    '<input type="checkbox" class="pwaLayerCb" data-id="' + L.id + '"' + (L.active ? ' checked' : '') + '>' +
                    '<span>' + escapeHtml(L.name) + (L.active ? '' : ' <span style="color:#aaa;font-size:10px;">(inactif)</span>') + '</span>' +
                    '</label>';
            }).join('');

        var projectsHtml = allProjects.length === 0
            ? '<div style="font-size:11px;color:#999;font-style:italic;">Aucun projet detecte</div>'
            : allProjects.map(function(P) {
                return '<label style="display:flex;align-items:center;gap:8px;padding:3px 0;cursor:pointer;font-size:12px;">' +
                    '<input type="checkbox" class="pwaProjectCb" data-id="' + P.id + '"' + (P.current ? ' checked' : '') + '>' +
                    '<span>' + escapeHtml(P.nom) + (P.current ? ' <span style="color:#16a085;font-size:10px;">(courant)</span>' : '') + '</span>' +
                    '</label>';
            }).join('');

        m.innerHTML =
            '<div style="background:#fff;border-radius:10px;max-width:560px;width:100%;max-height:90vh;overflow-y:auto;padding:20px 24px;">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">' +
            '<h2 style="margin:0;font-size:17px;color:var(--ink2,#5a3a1a);">Pre-charger une zone</h2>' +
            '<button id="pwaPCancel" style="background:none;border:none;font-size:22px;cursor:pointer;color:var(--ink3,#8b7355);">&times;</button>' +
            '</div>' +

            '<div style="margin-bottom:14px;font-size:12px;color:var(--ink2,#5a3a1a);">' +
            '<div style="font-weight:600;margin-bottom:6px;">Source de la zone:</div>' +
            // Quand une zone est deja enregistree, c'est ELLE (et ses zooms) que la fenetre reprend :
            // on le dit, au lieu d'afficher "zone visible" a tort (2026-12-06). La zone visible a
            // l'ecran devient un vrai choix, qui recalcule l'estimation.
            ((existingZone && !isCustom)
                ? '<label style="display:flex;align-items:center;gap:8px;padding:4px 0;cursor:pointer;">' +
                  '<input type="radio" name="pwaZoneSrc" value="existante" checked> Zone déjà enregistrée (zooms ' + existingZone.zmin + ' à ' + existingZone.zmax + ')' +
                  '</label>'
                : '') +
            '<label style="display:flex;align-items:center;gap:8px;padding:4px 0;cursor:pointer;">' +
            '<input type="radio" name="pwaZoneSrc" value="visible"' + ((isCustom || existingZone) ? '' : ' checked') + '> Zone visible à l’écran' +
            '</label>' +
            '<label style="display:flex;align-items:center;gap:8px;padding:4px 0;cursor:pointer;">' +
            '<input type="radio" name="pwaZoneSrc" value="draw"' + (isCustom && !_pendingCommunePolys ? ' checked' : '') + '> Dessiner manuellement un rectangle' +
            '</label>' +
            '<label style="display:flex;align-items:center;gap:8px;padding:4px 0;cursor:pointer;">' +
            '<input type="radio" name="pwaZoneSrc" value="commune"' + (_pendingCommunePolys ? ' checked' : '') + '> Selectionner une (ou plusieurs) commune(s) de Corse' +
            '</label>' +
            (_pendingCommunePolys ? '<div style="font-size:11px;color:#16a085;margin-top:4px;">' + _pendingCommunePolys.length + ' commune(s) selectionnee(s) : ' +
                escapeHtml(_pendingCommunePolys.map(function(p){return p.nom;}).slice(0,5).join(', ')) +
                (_pendingCommunePolys.length > 5 ? ' + ' + (_pendingCommunePolys.length - 5) + ' autre(s)' : '') + '</div>' : '') +
            (isCustom && !_pendingCommunePolys ? '<div style="font-size:11px;color:#16a085;margin-top:4px;">Rectangle defini: ' +
                bounds.getSouth().toFixed(3) + ',' + bounds.getWest().toFixed(3) + ' - ' +
                bounds.getNorth().toFixed(3) + ',' + bounds.getEast().toFixed(3) + '</div>' : '') +
            '</div>' +

            // Qualite : un choix simple qui regle les deux zooms (2026-12-06). HD = jusqu'au zoom le plus
            // fin que les couches servent en ligne, pour retrouver hors ligne le meme detail.
            '<label style="display:block;font-size:12px;color:var(--ink2,#5a3a1a);margin-bottom:10px;">Qualité<br>' +
            '<select id="pwaQual" style="width:100%;padding:7px;border:1px solid #ccc;border-radius:4px;">' +
            '<option value="std">Standard (zoom jusqu’à 17)</option>' +
            '<option value="hd">HD, comme en ligne (zoom jusqu’à ' + hdMax + ')</option>' +
            '<option value="perso">Personnalisé</option>' +
            '</select></label>' +
            '<div style="display:flex;gap:10px;margin-bottom:14px;">' +
            '<label style="flex:1;font-size:12px;color:var(--ink2,#5a3a1a);">Zoom min<br><input type="number" id="pwaZmin" min="6" max="20" value="' + minZ + '" style="width:100%;padding:6px;border:1px solid #ccc;border-radius:4px;"></label>' +
            '<label style="flex:1;font-size:12px;color:var(--ink2,#5a3a1a);">Zoom max<br><input type="number" id="pwaZmax" min="6" max="20" value="' + maxZ + '" style="width:100%;padding:6px;border:1px solid #ccc;border-radius:4px;"></label>' +
            '</div>' +

            '<details open style="margin-bottom:14px;border:1px solid var(--tagbg,#f0ebe3);border-radius:6px;padding:6px 12px;">' +
            '<summary style="font-size:12px;color:var(--ink2,#5a3a1a);font-weight:600;cursor:pointer;padding:4px 0;">Couches a pre-cacher (' + allLayers.filter(function(l){return l.active;}).length + '/' + allLayers.length + ' actives)</summary>' +
            '<div style="max-height:140px;overflow-y:auto;margin-top:6px;">' + layersHtml + '</div>' +
            '</details>' +

            '<details style="margin-bottom:14px;border:1px solid var(--tagbg,#f0ebe3);border-radius:6px;padding:6px 12px;">' +
            '<summary style="font-size:12px;color:var(--ink2,#5a3a1a);font-weight:600;cursor:pointer;padding:4px 0;">Projets a pre-cacher (' + allProjects.filter(function(p){return p.current;}).length + '/' + allProjects.length + ')</summary>' +
            '<div style="max-height:140px;overflow-y:auto;margin-top:6px;">' + projectsHtml + '</div>' +
            '<div style="font-size:10px;color:#999;margin-top:4px;">Pour chaque projet coche: les features (points/polygones) et photos seront mis en cache pour consultation offline.</div>' +
            '</details>' +

            (corseLvl
                ? '<div style="display:flex;align-items:flex-start;gap:8px;font-size:12px;color:#16a085;margin-bottom:12px;background:#eafaf6;border:1px solid #b8e6da;border-radius:4px;padding:8px 10px;">' +
                  '<select id="pwaCorseCtx" style="display:none;"><option value="" selected></option></select>' +
                  '<span>Contexte Corse deja telecharge a l\'installation (' +
                  (corseLvl === 'full' ? 'fond complet zooms 8-14' : 'zooms 8-10') +
                  '). Inutile de le re-telecharger.</span>' +
                  '</div>'
                : '<label style="display:block;font-size:12px;color:var(--ink2,#5a3a1a);margin-bottom:12px;">' +
                  'Contexte Corse (vue ile entiere hors-ligne)<br>' +
                  '<select id="pwaCorseCtx" style="width:100%;padding:6px;border:1px solid #ccc;border-radius:4px;margin-top:3px;">' +
                  '<option value="" selected>Aucun</option>' +
                  '<option value="10">Leger — zooms 8-10 (~3 Mo)</option>' +
                  '<option value="14">Detaille — couches 8-14, Plan IGN 8-15 (~350 Mo)</option>' +
                  '</select></label>') +

            (_pendingCommunePolys
                ? ''  // selection commune: le nom est auto-derive des communes
                : '<label style="display:block;font-size:12px;color:var(--ink2,#5a3a1a);margin-bottom:12px;">' +
                  'Nom de cette selection (pour la retrouver dans la liste)<br>' +
                  '<input type="text" id="pwaPName" maxlength="50" placeholder="Nom de la selection" ' +
                  'style="width:100%;padding:7px;border:1px solid #ccc;border-radius:4px;box-sizing:border-box;margin-top:3px;"></label>') +

            '<div id="pwaPEstim" style="font-size:11px;color:#666;background:var(--pan,#faf7f2);padding:8px;border-radius:4px;margin-bottom:12px;"></div>' +
            '<div id="pwaPProgress" style="display:none;margin-bottom:12px;"><div style="background:#eee;border-radius:4px;overflow:hidden;height:20px;"><div id="pwaPBar" style="background:var(--prim,#8b4513);height:100%;width:0%;transition:width 0.2s;"></div></div><div id="pwaPLabel" style="font-size:11px;color:#666;margin-top:4px;text-align:center;">0%</div></div>' +
            '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
            '<button id="pwaPCancel2" style="background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;">Annuler</button>' +
            '<button id="pwaPStart" style="background:var(--prim,#8b4513);color:#fff;border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;">Telecharger</button>' +
            '</div>' +
            '</div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }

        function getCheckedLayers() {
            var urls = [];
            m.querySelectorAll('input.pwaLayerCb:checked').forEach(function(cb) {
                var id = parseInt(cb.dataset.id);
                var item = allLayers.find(function(L) { return L.id === id; });
                if (item) urls.push(item.url);
            });
            return urls;
        }
        function getCheckedProjects() {
            var ids = [];
            m.querySelectorAll('input.pwaProjectCb:checked').forEach(function(cb) {
                ids.push(cb.dataset.id);
            });
            return ids;
        }

        function updateEstim() {
            var zmin = parseInt(document.getElementById('pwaZmin').value);
            var zmax = parseInt(document.getElementById('pwaZmax').value);
            if (zmin > zmax) { document.getElementById('pwaPEstim').textContent = 'zoom min > zoom max'; return; }
            var totalT = 0;
            for (var z = zmin; z <= zmax; z++) {
                var nb = bounds.getNorth(), sb = bounds.getSouth();
                var wb = bounds.getWest(), eb = bounds.getEast();
                var n = Math.pow(2, z);
                var xmin = Math.floor((wb + 180) / 360 * n);
                var xmax = Math.floor((eb + 180) / 360 * n);
                var ymin = Math.floor((1 - Math.log(Math.tan(nb * Math.PI / 180) + 1 / Math.cos(nb * Math.PI / 180)) / Math.PI) / 2 * n);
                var ymax = Math.floor((1 - Math.log(Math.tan(sb * Math.PI / 180) + 1 / Math.cos(sb * Math.PI / 180)) / Math.PI) / 2 * n);
                totalT += (Math.abs(xmax - xmin) + 1) * (Math.abs(ymax - ymin) + 1);
            }
            var nLayers = getCheckedLayers().length;
            var _ctxSel = document.getElementById('pwaCorseCtx');
            var corseCtxZmax = _ctxSel ? (parseInt(_ctxSel.value, 10) || 0) : 0;
            var includeCorse = corseCtxZmax > 0;
            // Estimation tuiles contexte Corse selon le zmax (par couche,
            // cumul 8..zmax, croissance ~x4 par niveau) :
            var corseTilesPerLayer = !includeCorse ? 0
                : (corseCtxZmax >= 14 ? 4300 : corseCtxZmax >= 13 ? 1300
                   : corseCtxZmax >= 12 ? 350 : corseCtxZmax >= 11 ? 90 : 25);
            // + Plan IGN pousse a z15 sur la Corse (detaille) : ~12800 tuiles
            var corseTiles = corseTilesPerLayer * nLayers
                + (corseCtxZmax >= 14 ? 12800 : 0);
            var totalTiles = totalT * nLayers + corseTiles;
            var nProjects = getCheckedProjects().length;
            var estMo = (totalTiles * 0.04).toFixed(1);

            // Estimation du temps: ~10 tuiles/sec en 4G avec parallelisme x8 SW
            // (debit reel limite par le serveur tuile, pas par la bande passante).
            // Si online : utiliser ~12 tuiles/s ; si reseau lent (Save-Data) : ~5/s.
            var rate = 10;
            if (navigator.connection) {
                if (navigator.connection.saveData) rate = 5;
                else if (navigator.connection.effectiveType === '4g') rate = 12;
                else if (navigator.connection.effectiveType === '3g') rate = 4;
                else if (navigator.connection.effectiveType === '2g') rate = 1;
            }
            var seconds = Math.ceil(totalTiles / rate);
            var timeStr;
            if (seconds < 60) timeStr = '~' + seconds + ' s';
            else if (seconds < 3600) timeStr = '~' + Math.ceil(seconds / 60) + ' min';
            else timeStr = '~' + (seconds / 3600).toFixed(1) + ' h';

            var summary = '<strong>' + totalTiles + ' tuiles</strong> · ~' + estMo + ' Mo · ' + nLayers + ' couche(s)';
            if (includeCorse) summary += ' + contexte Corse';
            summary += '<br><strong>Duree estimee: ' + timeStr + '</strong>';
            summary += ' <span style="color:#999;">(' + rate + ' tuiles/s)</span>';
            if (nProjects > 0) {
                summary += '<br>+ <strong>' + nProjects + ' projet(s)</strong> (data + photos, +qq sec a +qq min selon volume)';
            }
            document.getElementById('pwaPEstim').innerHTML = summary;
            m._cache = {
                zmin: zmin, zmax: zmax, totalAll: totalTiles, includeCorse: includeCorse,
                corseCtxZmax: corseCtxZmax,
                layerUrls: getCheckedLayers(), projectIds: getCheckedProjects()
            };
        }

        document.getElementById('pwaZmin').oninput = function() { try { majQual(); } catch(_e) {} updateEstim(); };
        document.getElementById('pwaZmax').oninput = function() { majQual(); updateEstim(); };
        // le choix de qualite regle les zooms ; une saisie a la main le passe sur "Personnalise"
        var qualEl = document.getElementById('pwaQual');
        function majQual() {
            var z1 = parseInt(document.getElementById('pwaZmin').value, 10), z2 = parseInt(document.getElementById('pwaZmax').value, 10);
            qualEl.value = (z1 === 14 && z2 === 17) ? 'std' : ((z1 === 14 && z2 === hdMax) ? 'hd' : 'perso');
        }
        qualEl.onchange = function() {
            if (qualEl.value === 'perso') return;
            document.getElementById('pwaZmin').value = 14;
            document.getElementById('pwaZmax').value = (qualEl.value === 'hd') ? hdMax : 17;
            updateEstim();
        };
        majQual();
        var _ctxSelEl = document.getElementById('pwaCorseCtx');
        if (_ctxSelEl) _ctxSelEl.onchange = updateEstim;
        m.querySelectorAll('input.pwaLayerCb').forEach(function(cb) { cb.onchange = updateEstim; });
        m.querySelectorAll('input.pwaProjectCb').forEach(function(cb) { cb.onchange = updateEstim; });
        function closeModal() {
            _pendingCommunePolys = null;  // purge la selection commune en attente
            m.remove();
        }
        document.getElementById('pwaPCancel').onclick = closeModal;
        document.getElementById('pwaPCancel2').onclick = closeModal;
        m.onclick = function(e) { if (e.target === m) closeModal(); };

        // Si user choisit "Dessiner" / "Commune", fermer modal et activer outil correspondant
        m.querySelectorAll('input[name="pwaZoneSrc"]').forEach(function(r) {
            r.onchange = function() {
                if (r.value === 'draw' && r.checked) {
                    _pendingCommunePolys = null;
                    m.remove();
                    activateRectangleDraw(map);
                } else if (r.value === 'commune' && r.checked) {
                    m.remove();
                    openCommuneSelector(map);
                } else if (r.value === 'visible' && r.checked) {
                    // Reset selection commune si on revient sur "visible"
                    if (_pendingCommunePolys) {
                        _pendingCommunePolys = null;
                        m.remove();
                        openPrecacheModal();
                        return;
                    }
                    // la zone devient reellement ce qui est a l'ecran, en qualite HD par defaut
                    bounds = map.getBounds();
                    document.getElementById('pwaZmin').value = 14;
                    document.getElementById('pwaZmax').value = hdMax;
                    try { majQual(); } catch(_e) {}
                    updateEstim();
                } else if (r.value === 'existante' && r.checked && existingZone) {
                    bounds = L.latLngBounds(existingZone.bounds[0], existingZone.bounds[1]);
                    document.getElementById('pwaZmin').value = existingZone.zmin;
                    document.getElementById('pwaZmax').value = existingZone.zmax;
                    try { majQual(); } catch(_e) {}
                    updateEstim();
                }
            };
        });

        document.getElementById('pwaPStart').onclick = function() {
            var c = m._cache;
            if (!c) return;
            if (c.layerUrls.length === 0 && c.projectIds.length === 0) {
                alert('Coche au moins une couche ou un projet a pre-cacher.');
                return;
            }
            if (c.totalAll > 5000) {
                if (!confirm('Telecharger ' + c.totalAll + ' tuiles ? Ca peut prendre plusieurs minutes et utiliser ~' + (c.totalAll * 0.04).toFixed(0) + ' Mo de stockage.')) return;
            }
            // Nom personnalise (ignore pour une selection commune: auto-nom)
            var _nameEl = document.getElementById('pwaPName');
            var _label = (_nameEl && _nameEl.value.trim()) ? _nameEl.value.trim() : null;
            // Verif quota navigateur avant de lancer (~45 Ko/tuile, conservateur)
            var _estBytes = c.totalAll * 45000;
            _checkQuotaBeforeDownload(_estBytes).then(function(ok) {
                if (!ok) return;
                _requestPersistentStorage(false);
                startPrecache(map, bounds, c.zmin, c.zmax,
                    (c.corseCtxZmax || (c.includeCorse ? 10 : 0)),
                    c.layerUrls, c.projectIds, null, _label);
            });
        };

        updateEstim();
    }

    // ===== Outil: tracer un rectangle pour la zone a pre-cacher =====
    // Strategie : Leaflet.Draw a un mauvais support tactile sur smartphone
    // (gele souvent l'UI). On utilise donc TOUJOURS l'implementation native
    // sur mobile, et Leaflet.Draw uniquement sur desktop si dispo.
    function _isMobile() {
        return /Mobi|Android|iPhone|iPad|iPod|Touch/.test(navigator.userAgent)
            || ('ontouchstart' in window)
            || (navigator.maxTouchPoints > 0);
    }
    function activateRectangleDraw(map) {
        if (!map) {
            showToast('Carte Leaflet non detectee.', 5000);
            return;
        }
        if (!_isMobile() && typeof L !== 'undefined' && L.Draw && L.Draw.Rectangle) {
            return activateLeafletDrawRect(map);
        }
        return activateNativeRect(map);
    }

    function activateLeafletDrawRect(map) {
        var cancelBtn = showDrawCancelButton(function() {
            drawer.disable();
            map.off(L.Draw.Event.CREATED, onCreated);
            document.removeEventListener('keydown', onEsc);
            openPrecacheModal();
        });
        var drawer = new L.Draw.Rectangle(map, {
            shapeOptions: { color: '#8b4513', weight: 2, fillOpacity: 0.15 }
        });
        drawer.enable();
        function onCreated(e) {
            map.off(L.Draw.Event.CREATED, onCreated);
            hideDrawCancelButton();
            document.removeEventListener('keydown', onEsc);
            var layer = e.layer;
            map.addLayer(layer);
            var b = layer.getBounds();
            setTimeout(function() { map.removeLayer(layer); }, 200);
            openPrecacheModal(b);
        }
        function onEsc(e) {
            if (e.key === 'Escape') {
                drawer.disable();
                map.off(L.Draw.Event.CREATED, onCreated);
                document.removeEventListener('keydown', onEsc);
                hideDrawCancelButton();
                openPrecacheModal();
            }
        }
        map.once(L.Draw.Event.CREATED, onCreated);
        document.addEventListener('keydown', onEsc);
    }

    function showDrawCancelButton(onCancel) {
        var existing = document.getElementById('pwaDrawCancel');
        if (existing) existing.remove();
        var b = document.createElement('button');
        b.id = 'pwaDrawCancel';
        b.textContent = 'Annuler le dessin';
        b.style.cssText =
            'position:fixed;top:60px;left:50%;transform:translateX(-50%);' +
            'z-index:100070;background:#e74c3c;color:#fff;border:none;' +
            'padding:10px 20px;border-radius:22px;font:600 13px var(--sans,Segoe UI,sans-serif);' +
            'cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,0.25);';
        b.onclick = function() {
            hideDrawCancelButton();
            if (typeof onCancel === 'function') onCancel();
        };
        (document.body || document.documentElement).appendChild(b);
        return b;
    }

    function hideDrawCancelButton() {
        var b = document.getElementById('pwaDrawCancel');
        if (b) b.remove();
    }

    // Implementation 2-clics: comme le dessin de polygone Leaflet.Draw.
    // Tap 1 = premier coin du rectangle, tap 2 = coin oppose.
    // Bien plus fiable sur mobile que le drag (pas de probleme de touchstart/move).
    // La carte reste navigable entre les 2 taps (pan/zoom OK).
    function activateNativeRect(map) {
        var firstCorner = null;
        var rectLayer = null;
        var firstMarker = null;
        var bannerEl = null;

        showDrawCancelButton(function() {
            cleanup();
            openPrecacheModal();
        });
        showInfoBanner('Tap 1 sur la carte pour le PREMIER coin du rectangle');

        function showInfoBanner(text) {
            if (bannerEl && bannerEl.parentNode) bannerEl.parentNode.removeChild(bannerEl);
            bannerEl = document.createElement('div');
            bannerEl.id = 'pwaDrawInfo';
            bannerEl.style.cssText =
                'position:fixed;top:110px;left:50%;transform:translateX(-50%);' +
                'z-index:100065;background:rgba(40,40,40,0.95);color:#fff;' +
                'padding:8px 16px;border-radius:18px;' +
                'font:600 12px var(--sans,Segoe UI,sans-serif);max-width:88vw;text-align:center;';
            bannerEl.textContent = text;
            (document.body || document.documentElement).appendChild(bannerEl);
        }

        function onClick(e) {
            if (!firstCorner) {
                // Premier clic
                firstCorner = e.latlng;
                firstMarker = L.circleMarker(e.latlng, {
                    radius: 8, color: '#8b4513', fillColor: '#f39c12',
                    weight: 3, fillOpacity: 1
                }).addTo(map);
                showInfoBanner('Tap 2 ailleurs sur la carte pour le COIN OPPOSE');
                showToast('Premier coin pose. Tape le coin oppose.', 3000);
            } else {
                // Deuxieme clic: valider
                var b = L.latLngBounds(firstCorner, e.latlng);
                var nePt = map.latLngToContainerPoint(b.getNorthEast());
                var swPt = map.latLngToContainerPoint(b.getSouthWest());
                var dx = Math.abs(nePt.x - swPt.x), dy = Math.abs(nePt.y - swPt.y);
                if (dx < 5 || dy < 5) {
                    // Rectangle minuscule: probable double-tap accidentel
                    showInfoBanner('Trop petit (' + dx + 'x' + dy + 'px). Tape plus loin.');
                    showToast('Rectangle trop petit, tape plus loin', 2500);
                    return;
                }
                // Tracer le rectangle final
                rectLayer = L.rectangle(b, {
                    color: '#8b4513', weight: 4, fillOpacity: 0.25, dashArray: '6,4'
                }).addTo(map);
                showToast('Rectangle OK (' + dx + 'x' + dy + 'px), ouverture du modal...', 1500);
                // Delai pour que l'utilisateur voie le rectangle avant le modal
                setTimeout(function() {
                    cleanup(true);
                    openPrecacheModal(b);
                }, 800);
            }
        }

        function onEsc(ev) {
            if (ev.key === 'Escape') {
                cleanup();
                openPrecacheModal();
            }
        }

        function cleanup(keepRect) {
            map.off('click', onClick);
            document.removeEventListener('keydown', onEsc);
            hideDrawCancelButton();
            if (bannerEl && bannerEl.parentNode) bannerEl.parentNode.removeChild(bannerEl);
            if (firstMarker) { try { map.removeLayer(firstMarker); } catch(_e) {} }
            firstMarker = null;
            firstCorner = null;
            if (rectLayer && !keepRect) {
                try { map.removeLayer(rectLayer); } catch(_e) {}
                rectLayer = null;
            } else if (rectLayer && keepRect) {
                var lyr = rectLayer;
                setTimeout(function() { try { map.removeLayer(lyr); } catch(_e) {} }, 1200);
                rectLayer = null;
            }
        }

        map.on('click', onClick);
        document.addEventListener('keydown', onEsc);
    }

    // ===== Construction des URLs et envoi au SW =====
    function findLeafletMap() {
        for (var k in window) {
            try {
                if (window[k] && window[k]._container && window[k]._container.classList &&
                    window[k]._container.classList.contains('leaflet-container')) {
                    return window[k];
                }
            } catch(e) {}
        }
        return null;
    }

    function countActiveTileLayers(map) {
        var count = 0;
        map.eachLayer(function(l) {
            if (l instanceof L.TileLayer && l._url && l._url.indexOf('{z}') !== -1) count++;
        });
        return Math.max(count, 1);
    }

    function collectTileLayerUrls(map) {
        var urls = [];
        map.eachLayer(function(l) {
            if (l instanceof L.TileLayer && l._url && l._url.indexOf('{z}') !== -1) {
                urls.push(l._url);
            }
        });
        return urls;
    }

    // Liste TOUS les TileLayer disponibles via le LayerControl (actifs + inactifs).
    // Folium attache les couches inactives au layer control. On parcourt:
    // - map._layers (actifs)
    // - le LayerControl Leaflet (actifs + inactifs)
    // - aussi les layers refs dans les variables globales Folium (layer_xxx)
    function listAvailableLayers(map) {
        var out = [];
        var seen = new Set();
        function tryAdd(lyr, name, active) {
            if (!lyr || !lyr._url || lyr._url.indexOf('{z}') === -1) return;
            var id = L.stamp(lyr);
            if (seen.has(id)) {
                // Mettre a jour active si on l'avait classe inactif et qu'on le voit actif
                if (active) {
                    out.forEach(function(o) { if (o.id === id) o.active = true; });
                }
                return;
            }
            seen.add(id);
            out.push({
                id: id,
                name: name || layerDisplayName(lyr),
                url: lyr._url,
                active: !!active
            });
        }

        // 1. Tous les layers Leaflet actifs sur la map
        map.eachLayer(function(l) {
            if (l instanceof L.TileLayer) tryAdd(l, null, true);
        });

        // 2. LayerControl Leaflet: cherche les references aux layers (actifs + inactifs)
        // Folium genere une variable globale type `layer_control_xxx` qui contient
        // les overlays et basemaps via `.options` ou `._layers`.
        var controls = [];
        for (var k in window) {
            try {
                var ctl = window[k];
                if (!ctl || typeof ctl !== 'object') continue;
                // Pattern Folium: variable nommee 'layer_control_*'
                if (k.indexOf('layer_control') === 0 && ctl._layers) controls.push(ctl);
                // Sinon: detection generique par presence de _layers + addBaseLayer/addOverlay
                else if (ctl._layers && (typeof ctl.addBaseLayer === 'function' || typeof ctl.addOverlay === 'function')) controls.push(ctl);
            } catch(e) {}
        }
        controls.forEach(function(ctl) {
            try {
                var entries = ctl._layers;
                if (!entries) return;
                // Differents formats selon version Leaflet: array ou object
                var iter = Array.isArray(entries) ? entries : Object.keys(entries).map(function(k) { return entries[k]; });
                iter.forEach(function(e) {
                    if (!e || !e.layer) return;
                    if (!(e.layer instanceof L.TileLayer)) return;
                    var isActive = map.hasLayer(e.layer);
                    tryAdd(e.layer, e.name, isActive);
                });
            } catch(e) {}
        });

        // 3. Backup: parcourir aussi les variables globales `tile_layer_*` Folium
        for (var k2 in window) {
            try {
                var v = window[k2];
                if (v && v instanceof L.TileLayer && k2.indexOf('tile_layer') === 0) {
                    tryAdd(v, null, map.hasLayer(v));
                }
            } catch(e) {}
        }

        // 4. Fallback: calques Corse-specifiques connus. Permet de pre-cacher
        // MEME si le calque n'est pas (encore) dans la map (cas du MNT LiDAR HD
        // ajoute en differe via setTimeout). On ajoute juste l'URL connue, sans
        // nettoyer du LayerControl. La detection par URL evite les doublons.
        var FALLBACK_LAYERS = [
            {
                name: 'MNT LiDAR HD (ombrage)',
                url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=IGNF_LIDAR-HD_MNT_ELEVATION.ELEVATIONGRIDCOVERAGE.SHADOW&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png',
                key: 'lidar-hd-shadow'
            },
            {
                name: 'Plan IGN J+1',
                url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.MAPS.BDUNI.J1&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png',
                key: 'plan-ign-j1'
            },
            {
                name: 'Satellite IGN HD',
                url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg',
                key: 'orthophotos-actuelles'
            },
            {
                name: 'Photo aerienne 1950-1965',
                url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS.1950-1965&STYLE=BDORTHOHISTORIQUE&TILEMATRIXSET=PM_0_18&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png',
                key: 'orthophotos-1950'
            },
            {
                name: 'Photo aerienne 1965-1980',
                url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS.1965-1980&STYLE=BDORTHOHISTORIQUE&TILEMATRIXSET=PM_3_18&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png',
                key: 'orthophotos-1965'
            },
            {
                name: 'Cadastre IGN (Parcellaire)',
                url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=CADASTRALPARCELS.PARCELLAIRE_EXPRESS&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png',
                key: 'cadastre-ign'
            },
            {
                // Plan Terrier Corse XVIIIe (WMTS: STYLE=nolegend, TMS=PM_6_18,
                // zooms 6-18 uniquement). La carte l'affiche en WMS -> non
                // cacheable ; le proposer ici en XYZ permet de le pre-cacher.
                name: 'Plan Terrier (XVIIIe)',
                url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.TERRIER_V2&STYLE=nolegend&TILEMATRIXSET=PM_6_18&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png',
                key: 'terrier'
            },
            {
                name: 'OpenStreetMap',
                url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
                key: 'osm'
            }
        ];
        FALLBACK_LAYERS.forEach(function(fb) {
            // Ne pas ajouter si une URL identique existe deja (dedupe par contenu)
            var alreadyHas = out.some(function(o) {
                // Comparaison par segment unique de l'URL (identifie le layer)
                // MNT LiDAR + Plan Terrier: TOUJOURS proposes en entree nommee
                // (suppression dedup desactivee -> visibles meme si une variante
                //  WMS / chargee en differe / mal nommee existe deja).
                if (fb.key === 'lidar-hd-shadow') return false;
                if (fb.key === 'terrier') return false;
                if (fb.key === 'plan-ign-j1') return o.url.indexOf('BDUNI.J1') >= 0;
                if (fb.key === 'orthophotos-actuelles') return /ORTHOIMAGERY\.ORTHOPHOTOS&/i.test(o.url) || /ORTHOIMAGERY\.ORTHOPHOTOS$/i.test(o.url.split('&')[0]);
                if (fb.key === 'orthophotos-1950') return o.url.indexOf('1950-1965') >= 0;
                if (fb.key === 'orthophotos-1965') return o.url.indexOf('1965-1980') >= 0;
                if (fb.key === 'cadastre-ign') return o.url.indexOf('CADASTRALPARCELS') >= 0;
                if (fb.key === 'osm') return o.url.indexOf('openstreetmap.org') >= 0;
                return false;
            });
            if (!alreadyHas) {
                // Genere un id stable (negatif pour distinguer des stamp Leaflet)
                var fakeId = -1000 - out.length;
                out.push({
                    id: fakeId,
                    name: fb.name + ' (suggere)',
                    url: fb.url,
                    active: false  // Inactif par defaut, l'utilisateur coche pour inclure
                });
            }
        });

        return out;
    }

    function layerDisplayName(l) {
        var attr = l.options.attribution || '';
        // Tenter d'extraire un nom court depuis l'attribution ou l'URL
        if (/openstreetmap/i.test(attr)) return 'OpenStreetMap';
        if (/opentopomap/i.test(attr)) return 'OpenTopoMap';
        if (/esri/i.test(attr)) return 'Satellite Esri';
        if (/bd ortho/i.test(attr) || /ORTHOPHOTOS&/i.test(l._url)) return 'Satellite IGN HD';
        if (/PLANIGN/i.test(l._url)) return 'IGN Plan v2';
        if (/BDUNI\.J1/i.test(l._url)) return 'Plan IGN J+1';
        if (/1950-1965/i.test(l._url)) return 'Ortho 1950-1965';
        if (/1965-1980/i.test(l._url)) return 'Ortho 1965-1980';
        if (/raster-tiles-corse/i.test(l._url)) {
            var m = /raster-tiles-corse\/([^\/]+)/.exec(l._url);
            return m ? 'Raster: ' + m[1] : 'Raster Corse';
        }
        return l._url.split('/')[2] || 'Couche';
    }

    // Liste les projets disponibles depuis le scope global Folium-injecte.
    function listAvailableProjects() {
        var projets = (typeof window.PROJETS_DISPONIBLES !== 'undefined' && window.PROJETS_DISPONIBLES) || [];
        var currentId = typeof window.PROJET_ID !== 'undefined' ? window.PROJET_ID: null;
        return projets.map(function(p) {
            return {
                id: p.id,
                nom: p.nom || ('Projet ' + p.id),
                current: (p.id == currentId)
            };
        });
    }

    // Bounds approximatifs de la Corse (pour pre-cache automatique du contexte
    // dezoomé : tu peux toujours voir la Corse complete meme hors-ligne).
    var CORSE_BOUNDS = { south: 41.30, west: 8.50, north: 43.05, east: 9.65 };

    // Niveau de contexte Corse deja telecharge ('light' = 8-10, 'full' = 8-14).
    // Flag GLOBAL (pas par carte) : le cache tuiles est partage par tout le
    // domaine GitHub Pages, donc valable pour toutes les cartes.
    function _getCorseContextLevel() {
        try { return localStorage.getItem('pwaCorseContextLevel') || ''; }
        catch(_e) { return ''; }
    }
    function _setCorseContextLevel(level) {
        try {
            if (level) localStorage.setItem('pwaCorseContextLevel', level);
            else localStorage.removeItem('pwaCorseContextLevel');
        } catch(_e) {}
    }

    // ===== Anti-eviction: stockage persistant + verif quota =====
    // navigator.storage.persist() : si accorde, le navigateur n'evince PLUS
    // automatiquement (seul un vidage manuel supprime). Accorde sans prompt
    // pour une PWA installee sur Android Chrome.
    function _requestPersistentStorage(verbose) {
        if (!(navigator.storage && navigator.storage.persist)) {
            return Promise.resolve(false);
        }
        var persistedCheck = navigator.storage.persisted
            ? navigator.storage.persisted() : Promise.resolve(false);
        return persistedCheck.then(function(already) {
            if (already) {
                console.log('[PWA] Stockage deja persistant');
                return true;
            }
            return navigator.storage.persist().then(function(granted) {
                console.log('[PWA] Stockage persistant: ' + (granted ? 'ACCORDE' : 'refuse'));
                if (verbose) {
                    showToast(granted
                        ? 'Stockage persistant activé : les tuiles ne seront plus effacées automatiquement.'
                        : 'Stockage persistant refusé. Installer la carte sur l\'écran d\'accueil permet de l\'obtenir.', 6000);
                }
                return granted;
            }).catch(function() { return false; });
        }).catch(function() { return false; });
    }

    // {usage, quota, available} en octets, ou null si API indispo
    function _storageEstimate() {
        if (!(navigator.storage && navigator.storage.estimate)) {
            return Promise.resolve(null);
        }
        return navigator.storage.estimate().then(function(e) {
            var usage = e.usage || 0, quota = e.quota || 0;
            return { usage: usage, quota: quota, available: Math.max(0, quota - usage) };
        }).catch(function() { return null; });
    }

    // Verifie si estimatedBytes rentre dans l'espace dispo. Promise<bool> :
    // true = continuer (OK ou utilisateur confirme malgre l'avertissement).
    function _checkQuotaBeforeDownload(estimatedBytes) {
        return _storageEstimate().then(function(est) {
            if (!est || !est.quota) return true;  // API indispo: ne pas bloquer
            if (estimatedBytes > est.available * 0.9) {
                var needMo = Math.round(estimatedBytes / 1e6);
                var freeMo = Math.round(est.available / 1e6);
                return confirm(
                    'Espace de stockage potentiellement insuffisant.\n\n' +
                    'Telechargement estime: ~' + needMo + ' Mo\n' +
                    'Espace disponible: ~' + freeMo + ' Mo\n\n' +
                    'Le navigateur risque de refuser ou d\'evincer des tuiles en cours de route.\n' +
                    'Telecharger quand meme ?');
            }
            return true;
        });
    }

    // ===== Persistance + visualisation de la zone pre-cachee =====
    // On stocke les bounds + zoom range dans localStorage par carte.
    // L'utilisateur peut afficher cette zone sur la carte a tout moment via
    // le menu, et l'ajuster en redessinant.
    function _zoneKey() {
        var fn = (location.pathname.split('/').pop()) || 'carte.html';
        return 'pwaPrecachedZone_' + fn;
    }
    function getStoredZone() {
        try { return JSON.parse(localStorage.getItem(_zoneKey()) || 'null'); }
        catch(_e) { return null; }
    }
    function setStoredZone(zone) {
        try { localStorage.setItem(_zoneKey(), JSON.stringify(zone)); } catch(_e) {}
    }
    function clearStoredZone() {
        try { localStorage.removeItem(_zoneKey()); } catch(_e) {}
    }
    // Flag: l'utilisateur a-t-il explicitement masque la zone ?
    // Par defaut la zone est AFFICHEE (en ligne comme hors-ligne). Si l'utilisateur
    // clique "Masquer", on memorise pour ne plus l'afficher au prochain chargement.
    function _zoneHiddenKey() {
        var fn = (location.pathname.split('/').pop()) || 'carte.html';
        return 'pwaZoneHidden_' + fn;
    }
    function _zoneHiddenByUser() {
        try { return localStorage.getItem(_zoneHiddenKey()) === '1'; }
        catch(_e) { return false; }
    }
    function _setZoneHidden(hidden) {
        try {
            if (hidden) localStorage.setItem(_zoneHiddenKey(), '1');
            else localStorage.removeItem(_zoneHiddenKey());
        } catch(_e) {}
    }

    // Layer Leaflet pour afficher la zone precachee (rectangle OU polygones communes).
    // `_zoneLayer` peut etre un seul layer ou un FeatureGroup si plusieurs polygones.
    var _zoneLayer = null;
    function showPrecachedZoneOnMap(persistent) {
        var map = findLeafletMap();
        if (!map) return false;
        var zone = getStoredZone();
        if (!zone || !zone.bounds) {
            showToast('Aucune zone pre-cachee enregistree pour cette carte.', 4000);
            return false;
        }
        if (_zoneLayer) try { map.removeLayer(_zoneLayer); } catch(_e) {}
        var bb = L.latLngBounds(zone.bounds[0], zone.bounds[1]);
        var hasCommunes = zone.communes && zone.communes.length > 0;
        // Contour purement visuel: PAS de popup (inutile au clic) et
        // interactive:false -> les clics passent a travers vers la carte.
        if (hasCommunes) {
            var group = L.featureGroup();
            zone.communes.forEach(function(c) {
                (c.polygons || []).forEach(function(poly) {
                    L.polygon(poly, {
                        color: '#262330', weight: 1.5, fill: false,
                        dashArray: '6,4', interactive: false
                    }).addTo(group);
                });
            });
            _zoneLayer = group.addTo(map);
        } else {
            _zoneLayer = L.rectangle(bb, {
                color: '#262330', weight: 2, fill: false,
                dashArray: '8,4', interactive: false
            }).addTo(map);
        }
        // Fit sur la zone si demande
        if (!persistent) map.fitBounds(bb, { padding: [40, 40] });
        return true;
    }
    function hidePrecachedZoneOnMap() {
        var map = findLeafletMap();
        if (_zoneLayer && map) try { map.removeLayer(_zoneLayer); } catch(_e) {}
        _zoneLayer = null;
    }
    function isPrecachedZoneVisible() {
        return _zoneLayer !== null;
    }

    // deepLayerSpec: { url, zmax } -> une couche precise (ex: Plan IGN J+1,
    // tuiles legeres) cachee plus profond que les autres sur la meme emprise.
    async function startPrecache(map, bounds, zmin, zmax, includeCorse, customLayerUrls, projectIds, precacheTag, precacheLabel, deepLayerSpec) {
        if (!navigator.serviceWorker.controller) {
            alert('Service Worker non actif (la page doit etre en HTTPS et rechargee).');
            return;
        }
        var layerUrls = customLayerUrls || collectTileLayerUrls(map);
        if (layerUrls.length === 0) {
            alert('Aucune couche de tuiles selectionnee.');
            return;
        }
        var tileUrls = [];

        function addTilesForBounds(z, nb, sb, wb, eb, templates) {
            var tpls = templates || layerUrls;
            var n = Math.pow(2, z);
            var xmin = Math.floor((wb + 180) / 360 * n);
            var xmax = Math.floor((eb + 180) / 360 * n);
            var ymin = Math.floor((1 - Math.log(Math.tan(nb * Math.PI / 180) + 1 / Math.cos(nb * Math.PI / 180)) / Math.PI) / 2 * n);
            var ymax = Math.floor((1 - Math.log(Math.tan(sb * Math.PI / 180) + 1 / Math.cos(sb * Math.PI / 180)) / Math.PI) / 2 * n);
            for (var x = Math.min(xmin, xmax); x <= Math.max(xmin, xmax); x++) {
                for (var y = Math.min(ymin, ymax); y <= Math.max(ymin, ymax); y++) {
                    tpls.forEach(function(tpl) {
                        if (tpl.indexOf('{s}') !== -1) {
                            ['a','b','c'].forEach(function(sub) {
                                tileUrls.push(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y).replace('{s}', sub));
                            });
                        } else {
                            tileUrls.push(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y));
                        }
                    });
                }
            }
        }

        // 1. Zone selectionnee aux zooms demandes
        var nb = bounds.getNorth(), sb = bounds.getSouth();
        var wb = bounds.getWest(), eb = bounds.getEast();
        for (var z = zmin; z <= zmax; z++) {
            addTilesForBounds(z, nb, sb, wb, eb);
        }

        // 1bis. Couche dediee (ex: Plan IGN J+1, tuiles legeres) poussee plus
        // profond sur la meme emprise -> rendu net a zoom eleve sans gonfler
        // le stockage des couches lourdes.
        var _effZmax = zmax;
        if (deepLayerSpec && deepLayerSpec.url && deepLayerSpec.zmax > zmax) {
            for (var dz = zmax + 1; dz <= deepLayerSpec.zmax; dz++) {
                addTilesForBounds(dz, nb, sb, wb, eb, [deepLayerSpec.url]);
            }
            _effZmax = deepLayerSpec.zmax;
        }

        // 2. Contexte Corse optionnel. includeCorse = zmax du contexte
        //    (nombre) ; true historique => 10. Zooms 8..ctxZmax sur la Corse.
        if (includeCorse) {
            var ctxZmax = (typeof includeCorse === 'number' && includeCorse >= 8)
                ? includeCorse: 10;
            for (var cz = 8; cz <= ctxZmax; cz++) {
                if (cz >= zmin && cz <= zmax) continue;
                addTilesForBounds(cz, CORSE_BOUNDS.north, CORSE_BOUNDS.south, CORSE_BOUNDS.west, CORSE_BOUNDS.east);
            }
            // Contexte detaille (ctxZmax >= 14) : pousser le Plan IGN J+1
            // (couche legere) jusqu'a z15 sur toute la Corse, comme l'install
            // complet. Les couches lourdes restent a ctxZmax.
            if (ctxZmax >= 14) {
                var _planUrl = null;
                for (var _pi = 0; _pi < layerUrls.length; _pi++) {
                    if (/GEOGRAPHICALGRIDSYSTEMS\.PLANIGNV2|GEOGRAPHICALGRIDSYSTEMS\.MAPS\.BDUNI\.J1/i.test(layerUrls[_pi])) {
                        _planUrl = layerUrls[_pi]; break;
                    }
                }
                if (_planUrl) {
                    for (var pz = ctxZmax + 1; pz <= 15; pz++) {
                        addTilesForBounds(pz, CORSE_BOUNDS.north, CORSE_BOUNDS.south,
                            CORSE_BOUNDS.west, CORSE_BOUNDS.east, [_planUrl]);
                    }
                }
            }
        }

        // 3. Pre-cache des projets: on doit fetch EXACTEMENT les memes URLs
        // que l'app a l'execution (loadCustomFeatures / loadModifications),
        // sinon la cle de cache du SW ne matche pas -> rien hors-ligne.
        //   loadCustomFeatures: /custom_features?select=*&order=created_at.desc
        //                        [&projet_id=eq.<pid>]&limit=1000&offset=<n>
        //   loadModifications  : /corrections?select=*&projet_id=eq.<pid>
        var projectPhotoUrls = [];
        if (projectIds && projectIds.length > 0) {
            showToast('Telechargement data des projets...', 3000);
            var supaBase = (typeof window.SUPABASE_URL !== 'undefined' && window.SUPABASE_URL) || '';
            var supaKey = (typeof window.SUPABASE_KEY !== 'undefined' && window.SUPABASE_KEY) || '';
            var supaHdr = { apikey: supaKey, Authorization: 'Bearer ' + supaKey };
            for (var pi = 0; pi < projectIds.length && supaBase && supaKey; pi++) {
                var pid = projectIds[pi];
                try {
                    // 3a. custom_features (pagine par 1000, URL byte-exacte)
                    var cfBase = supaBase + '/rest/v1/custom_features?select=*&order=created_at.desc'
                        + '&projet_id=eq.' + encodeURIComponent(pid);
                    var offset = 0, pageSize = 1000, total = 0;
                    while (true) {
                        var cfUrl = cfBase + '&limit=' + pageSize + '&offset=' + offset;
                        var cfResp = await fetch(cfUrl, { headers: supaHdr });
                        if (!cfResp.ok) break;
                        var page = await cfResp.json();
                        if (!Array.isArray(page)) break;
                        page.forEach(function(f) {
                            if (f.photo_url) projectPhotoUrls.push(f.photo_url);
                            if (f.photo_url2) projectPhotoUrls.push(f.photo_url2);
                        });
                        total += page.length;
                        if (page.length < pageSize) break;
                        offset += pageSize;
                        if (offset > 50000) break;  // garde-fou
                    }
                    // 3b. corrections (loadModifications, vue projet)
                    var corrUrl = supaBase + '/rest/v1/corrections?select=*&projet_id=eq.' + pid;
                    try { await fetch(corrUrl, { headers: supaHdr }); } catch (e2) {}
                    console.log('[Pre-cache] Projet ' + pid + ' : ' + total + ' features + corrections');
                } catch (e) {
                    console.warn('[Pre-cache] Echec projet ' + pid + ' :', e);
                }
            }
        }

        // 4. Concatener tuiles + photos pour un seul send au SW
        var allUrls = tileUrls.concat(projectPhotoUrls);

        var modal = document.getElementById('pwaPrecacheModal');
        if (modal) {
            modal.querySelector('#pwaPProgress').style.display = 'block';
            modal.querySelector('#pwaPStart').disabled = true;
        }

        var ch = new MessageChannel();
        ch.port1.onmessage = function(ev) {
            var d = ev.data;
            if (d.progress === undefined) return;
            window._pwaPcVu = Date.now();          // le telechargement avance (voir _pwaPcReprise)
            if (d.done) _pwaPcFin();
            var pct = d.total ? Math.round((d.progress / d.total) * 100) : 0;
            // Progression: barre dans la modale si ouverte, sinon bandeau leger
            // (cas du pre-cache declenche a l'installation, sans modale).
            if (modal) {
                modal.querySelector('#pwaPBar').style.width = pct + '%';
                modal.querySelector('#pwaPLabel').textContent = d.progress + ' / ' + d.total + ' (' + pct + '%)' + (d.errors ? ' — ' + d.errors + ' erreurs' : '');
            } else {
                _updatePrecacheBanner(d.progress, d.total, pct, d.errors, d.done);
            }
            // Completion: TOUJOURS executee (independante de la modale) sinon
            // la zone n'est jamais sauvegardee quand on pre-cache depuis l'install.
            if (d.done) {
                var zone = {
                    bounds: [
                        [bounds.getSouth(), bounds.getWest()],
                        [bounds.getNorth(), bounds.getEast()]
                    ],
                    zmin: zmin, zmax: _effZmax,
                    includeCorse: !!includeCorse,
                    nLayers: layerUrls.length,
                    timestamp: Date.now()
                };
                if (_pendingCommunePolys) {
                    zone.communes = _pendingCommunePolys.map(function(p) {
                        return { code: p.code, nom: p.nom, polygons: p.polygons };
                    });
                    _pendingCommunePolys = null;
                }
                setStoredZone(zone);
                _setZoneHidden(false);  // nouvelle zone: afficher par defaut
                // Memoriser le niveau de contexte Corse pour ne plus le reproposer
                if (precacheTag === 'corse-full') _setCorseContextLevel('full');
                else if (precacheTag === 'corse-light') _setCorseContextLevel('light');
                // Enregistrer ce batch pour suppression selective ulterieure
                try {
                    var _isCtxB = (precacheTag === 'corse-light' || precacheTag === 'corse-full');
                    var _lbl = precacheLabel;
                    if (!_lbl) {
                        if (_isCtxB) {
                            _lbl = precacheTag === 'corse-full'
                                ? 'Contexte Corse complet (8-14)'
                                : 'Contexte Corse leger (8-10)';
                        } else if (zone.communes && zone.communes.length) {
                            _lbl = 'Communes: ' + zone.communes.map(function(c){return c.nom;})
                                .slice(0, 3).join(', ') +
                                (zone.communes.length > 3 ? ' +' + (zone.communes.length - 3) : '');
                        } else {
                            _lbl = 'Zone (zoom ' + zmin + '-' + zmax + ')';
                        }
                    }
                    dbBatchPut({
                        id: 'pcb-' + Date.now(),
                        label: _lbl,
                        kind: _isCtxB ? 'context' : 'tiles',
                        contextCache: _isCtxB,
                        date: Date.now(),
                        zmin: zmin, zmax: _effZmax,
                        count: allUrls.length,
                        urls: _isCtxB ? [] : allUrls  // context = cache dedie, pas besoin des urls
                    });
                } catch(_e) { console.warn('[PWA] Enregistrement batch echoue:', _e); }
                try { showPrecachedZoneOnMap(true); } catch(_e) {}
                // Nouveau zoom max cache -> re-caler le maxNativeZoom adaptatif
                setTimeout(function() {
                    try { _applyAdaptiveNativeZoom(); } catch(_e) {}
                }, 800);
                setTimeout(function() {
                    if (modal && modal.parentNode) modal.remove();
                    showToast('Pre-cache termine: ' + d.progress + ' elements' + (d.errors ? ' (' + d.errors + ' erreurs)' : ''));
                }, 500);
            }
        };
        // context=true -> le SW range ces tuiles dans CTX_CACHE (preserve au
        // vidage de cache sauf choix explicite de l'utilisateur).
        var _isCtx = (precacheTag === 'corse-light' || precacheTag === 'corse-full');
        // Le travail en cours est note (zone, zooms, couches) pour pouvoir le REPRENDRE si Android
        // suspend la page ; l'ecran est maintenu allume tant que la carte reste au premier plan.
        try {
            if (bounds && typeof bounds.getSouth === 'function') {
                var _anc = null;
                try { _anc = JSON.parse(localStorage.getItem('pwaPrecacheEnCours') || 'null'); } catch(_e) {}
                localStorage.setItem('pwaPrecacheEnCours', JSON.stringify({
                    b: [[bounds.getSouth(), bounds.getWest()], [bounds.getNorth(), bounds.getEast()]],
                    zmin: zmin, zmax: zmax, corse: includeCorse || null, couches: customLayerUrls || null,
                    projets: projectIds || null, tag: precacheTag || null, nom: precacheLabel || null,
                    fin: deepLayerSpec || null, t: (_anc && _anc.t) || Date.now(), n: (_anc && _anc.n) || 0
                }));
            }
        } catch(_e2) {}
        window._pwaPcVu = Date.now();
        _pwaPcEcran(true);
        navigator.serviceWorker.controller.postMessage(
            { type: 'PRECACHE_URLS', urls: allUrls, context: _isCtx }, [ch.port2]);
    }
    // Ecran maintenu allume pendant un telechargement hors ligne (relache a la fin).
    var _pwaPcVerrou = null;
    function _pwaPcEcran(on) {
        try {
            if (on) {
                if (_pwaPcVerrou || !(navigator.wakeLock && navigator.wakeLock.request)) return;
                navigator.wakeLock.request('screen').then(function(v) {
                    _pwaPcVerrou = v;
                    try { v.addEventListener('release', function() { _pwaPcVerrou = null; }); } catch(_e) {}
                }).catch(function() {});
            } else if (_pwaPcVerrou) {
                var v0 = _pwaPcVerrou; _pwaPcVerrou = null;
                try { v0.release(); } catch(_e) {}
            }
        } catch(_e2) {}
    }
    function _pwaPcFin() {
        try { localStorage.removeItem('pwaPrecacheEnCours'); } catch(_e) {}
        _pwaPcEcran(false);
    }
    // Reprise d'un telechargement interrompu (page suspendue, ecran eteint, application quittee).
    // Les tuiles deja recues ne sont pas redemandees : le service worker les saute. Pas de reprise
    // si le telechargement avance encore, s'il a plus d'un jour, ou apres cinq tentatives.
    function _pwaPcReprise() {
        var job = null;
        try { job = JSON.parse(localStorage.getItem('pwaPrecacheEnCours') || 'null'); } catch(_e) { job = null; }
        if (!job || !job.b) return;
        if (Date.now() - (window._pwaPcVu || 0) < 20000) { _pwaPcEcran(true); return; }
        if (Date.now() - (job.t || 0) > 86400000 || (job.n || 0) >= 5) { _pwaPcFin(); return; }
        if (!(navigator.serviceWorker && navigator.serviceWorker.controller) || navigator.onLine === false) return;
        var map = findLeafletMap();
        if (!map) return;
        job.n = (job.n || 0) + 1;
        try { localStorage.setItem('pwaPrecacheEnCours', JSON.stringify(job)); } catch(_e2) {}
        showToast('Reprise du téléchargement hors ligne interrompu…', 5000);
        try {
            startPrecache(map, L.latLngBounds(job.b[0], job.b[1]), job.zmin, job.zmax, job.corse, job.couches, job.projets, job.tag, job.nom, job.fin);
        } catch(_e3) {}
    }
    document.addEventListener('visibilitychange', function() {
        if (document.visibilityState === 'visible') setTimeout(_pwaPcReprise, 1500);
    });
    setTimeout(_pwaPcReprise, 9000);

    // ===== Bandeau de progression leger (pre-cache sans modale) =====
    // Utilise quand le pre-cache est declenche depuis le flux d'installation
    // (pas de modale pwaPrecacheModal ouverte). Petit bandeau en haut, discret.
    function _updatePrecacheBanner(progress, total, pct, errors, done) {
        var b = document.getElementById('pwaPrecacheBanner');
        if (!b) {
            b = document.createElement('div');
            b.id = 'pwaPrecacheBanner';
            b.style.cssText =
                'position:fixed !important;top:14px !important;left:50% !important;' +
                'transform:translateX(-50%);z-index:100045 !important;' +
                'display:flex;align-items:center;gap:10px;padding:8px 16px;' +
                'background:rgba(40,40,40,0.95);color:#fff;border-radius:20px;' +
                'box-shadow:0 4px 14px rgba(0,0,0,0.25);font:600 12px var(--sans,Segoe UI,sans-serif);' +
                'max-width:90vw;';
            (document.body || document.documentElement).appendChild(b);
        }
        if (done) {
            b.innerHTML = 'Fond de carte hors ligne prêt (' + progress + ' tuiles' +
                (errors ? ', ' + errors + ' erreurs' : '') + ')';
            setTimeout(function() { if (b.parentNode) b.parentNode.removeChild(b); }, 5000);
            return;
        }
        b.innerHTML =
            '<span style="display:inline-block;width:60px;height:6px;background:rgba(255,255,255,0.25);border-radius:3px;overflow:hidden;">' +
            '<span style="display:block;height:100%;width:' + pct + '%;background:#27ae60;transition:width .3s;"></span></span>' +
            '<span>Téléchargement hors ligne ' + pct + ' % (' + progress + '/' + total + ')</span>';
    }

    // ===== Pre-cache Corse complete (declenche a l'installation) =====
    // kind = 'light'  -> zooms 8-10  (~quelques Mo, reperage ile entiere)
    // kind = 'full'   -> zooms 8-14  (~350 Mo, routes/chemins partout)
    // Attend que le SW soit actif + la carte prete (retries), puis lance
    // startPrecache sur la bbox Corse avec les couches actives.
    function _startCorsePrecache(kind, _attempt) {
        if (kind !== 'light' && kind !== 'full') return;
        _attempt = _attempt || 0;
        var map = findLeafletMap();
        var swReady = navigator.serviceWorker && navigator.serviceWorker.controller;
        if ((!map || !swReady) && _attempt < 20) {
            setTimeout(function() { _startCorsePrecache(kind, _attempt + 1); }, 700);
            return;
        }
        if (!map || !swReady) {
            showToast('Préchargement de la Corse impossible (carte ou Service Worker non prêt). Réessayer par « Pré-charger une zone ».', 7000);
            return;
        }
        // Jeu de couches DETERMINISTE (independant des calques affiches) :
        // Satellite HD IGN + Plan IGN J+1. On reutilise en priorite l'URL
        // reelle de la couche sur la carte (pour que l'affichage hors-ligne
        // corresponde), sinon l'URL canonique connue.
        var _avail = (typeof listAvailableLayers === 'function')
            ? listAvailableLayers(map) : [];
        function _findUrl(re) {
            for (var i = 0; i < _avail.length; i++) {
                if (_avail[i].url && re.test(_avail[i].url)) return _avail[i].url;
            }
            return null;
        }
        var SAT_FALLBACK = 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg';
        var PLAN_FALLBACK = 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png';
        var satUrl = _findUrl(/ORTHOIMAGERY\.ORTHOPHOTOS(?!\.\d)/i) || SAT_FALLBACK;
        var planUrl = _findUrl(/GEOGRAPHICALGRIDSYSTEMS\.PLANIGNV2/i)
            || _findUrl(/GEOGRAPHICALGRIDSYSTEMS\.MAPS\.BDUNI\.J1/i) || PLAN_FALLBACK;
        // Light ET full conservent les 2 couches (satellite + Plan IGN J+1).
        var layerUrls = [satUrl, planUrl];
        var bounds = L.latLngBounds(
            [CORSE_BOUNDS.south, CORSE_BOUNDS.west],
            [CORSE_BOUNDS.north, CORSE_BOUNDS.east]
        );
        var zmax = (kind === 'full') ? 14 : 10;
        // Plan IGN J+1 reste a z14 comme le satellite (pas de z15 : trop lourd).
        var _deepSpec = null;
        // Estimation: light (sat+plan 8-10) ~10 Mo ; full (sat+plan 8-14) ~280 Mo.
        var _estBytes = (kind === 'full' ? 280 : 10) * 1e6;
        _checkQuotaBeforeDownload(_estBytes).then(function(okq) {
            if (!okq) { showToast('Telechargement annule (espace insuffisant).', 5000); return; }
            _requestPersistentStorage(false);
            showToast(kind === 'full'
                ? ('Telechargement du fond Corse complet'
                   + (_deepSpec ? ' + Plan IGN detaille (z15)' : '')
                   + '. Garder l\'app ouverte...')
                : 'Telechargement du contexte Corse (leger)...', 6000);
            startPrecache(map, bounds, 8, zmax, false, layerUrls, [],
                'corse-' + kind, null, _deepSpec);
        });
    }

    // ===== Personnalisation nom du raccourci PWA =====
    // Le nom du raccourci vient du manifest (genere dynamiquement au chargement
    // depuis localStorage 'pwaCustomName_<fichier>'). Pour personnaliser, on
    // ouvre une modal qui prend une saisie utilisateur, on sauvegarde et on
    // recharge la page (le manifest est figé au load).

    function getCurrentCustomName() {
        var fn = (location.pathname.split('/').pop()) || 'carte.html';
        var key = 'pwaCustomName_' + fn;
        try { return { key: key, name: localStorage.getItem(key) || '' }; }
        catch(_e) { return { key: key, name: '' }; }
    }

    // Applique le nom personnalise du raccourci AUX 3 CANAUX, depuis pwa-ui.js
    // (donc valable pour TOUTES les cartes, meme anciennes non regenerees) :
    //  - manifest.name/short_name (Chrome WebAPK) : on remplace le <link manifest>
    //  - document.title (fallback raccourci Chrome + onglet)
    //  - <meta apple-mobile-web-app-title> (iOS Safari ignore le manifest)
    // Doit s'executer TOT (avant que l'utilisateur declenche l'install) : OK
    // car pwa-ui.js est en defer -> s'execute apres le parse du <head>.
    function _applyCustomShortcutName() {
        var fn = (location.pathname.split('/').pop()) || 'carte.html';
        var customName = '';
        try { customName = (localStorage.getItem('pwaCustomName_' + fn) || '').trim(); }
        catch(_e) {}
        if (!customName) return;  // pas de nom perso: ne rien forcer
        try { document.title = customName; } catch(_e) {}
        try {
            var am = document.getElementById('pwaAppleTitle')
                || document.querySelector('meta[name="apple-mobile-web-app-title"]');
            if (!am) {
                am = document.createElement('meta');
                am.setAttribute('name', 'apple-mobile-web-app-title');
                document.head.appendChild(am);
            }
            am.setAttribute('content', customName.slice(0, 30));
        } catch(_e) {}
        try {
            // Remplacer le manifest (genere par le script inline avec l'ancien nom)
            var manifest = {
                name: customName.slice(0, 60),
                short_name: customName.length > 12 ? customName.slice(0, 12) : customName,
                description: 'Carte des toponymes cadastraux corses',
                start_url: fn,
                scope: './',
                display: 'standalone',
                orientation: 'any',
                background_color: '#eef0f0',
                theme_color: '#b8744a',
                lang: 'fr',
                icons: [
                    { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
                    { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
                    { src: 'icon-192-maskable.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' }
                ]
            };
            var blob = new Blob([JSON.stringify(manifest)], { type: 'application/manifest+json' });
            var url = URL.createObjectURL(blob);
            // Retirer les anciens <link rel="manifest">
            document.querySelectorAll('link[rel="manifest"]').forEach(function(l) {
                try { l.parentNode.removeChild(l); } catch(_e) {}
            });
            var link = document.createElement('link');
            link.rel = 'manifest';
            link.href = url;
            document.head.appendChild(link);
            console.log('[PWA] Nom raccourci applique via pwa-ui.js: ' + customName);
        } catch(_e) {
            console.warn('[PWA] _applyCustomShortcutName echoue:', _e);
        }
    }
    // Execution immediate (pas dans un listener load) pour devancer l'install.
    _applyCustomShortcutName();

    function openRenameShortcutModal(onSave) {
        var existing = document.getElementById('pwaRenameModal');
        if (existing) { existing.remove(); return; }
        var cur = getCurrentCustomName();
        var defaultName = cur.name || (document.title || '').trim().replace(/^(Folium\s+Map|carte_polygones_[\w-]+)\s*[-_]?\s*/i, '');

        var m = document.createElement('div');
        m.id = 'pwaRenameModal';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10500;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        m.innerHTML =
            '<div style="background:#fff;border-radius:10px;max-width:460px;width:100%;padding:20px 24px;">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
            '<h2 style="margin:0;font-size:17px;color:var(--ink2,#5a3a1a);">Nom du raccourci</h2>' +
            '<button id="pwaRClose" style="background:none;border:none;font-size:22px;cursor:pointer;color:var(--ink3,#8b7355);">&times;</button>' +
            '</div>' +
            '<p style="margin:0 0 14px;font-size:12px;color:#666;line-height:1.5;">Nom du raccourci sur l\'ecran d\'accueil (max 12 caracteres).</p>' +
            '<input type="text" id="pwaRInput" maxlength="60" value="' + escapeHtml(defaultName) + '" placeholder="Nom du raccourci" style="width:100%;padding:10px;border:1px solid #ccc;border-radius:6px;font-size:14px;margin-bottom:6px;">' +
            '<div id="pwaRPreview" style="font-size:11px;color:#888;margin-bottom:14px;"></div>' +
            '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
            '<button id="pwaRReset" style="background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;">Defaut</button>' +
            '<button id="pwaRCancel" style="background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;">Annuler</button>' +
            '<button id="pwaRSave" style="background:var(--prim,#8b4513);color:#fff;border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;">Sauvegarder</button>' +
            '</div>' +
            '</div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }
        var input = document.getElementById('pwaRInput');
        var preview = document.getElementById('pwaRPreview');
        function updatePreview() {
            var v = (input.value || '').trim();
            var sn = v.length > 12 ? v.slice(0, 12) : v;
            preview.innerHTML = 'Apparaitra sur l\'ecran d\'accueil: <strong>' + escapeHtml(sn || '(vide)') + '</strong>' +
                (v.length > 12 ? ' <span style="color:#c0392b;">(tronque de "' + escapeHtml(v) + '")</span>' : '');
        }
        input.addEventListener('input', updatePreview);
        setTimeout(function() { input.focus(); input.select(); }, 50);
        updatePreview();

        document.getElementById('pwaRClose').onclick = function() { m.remove(); };
        document.getElementById('pwaRCancel').onclick = function() { m.remove(); };
        m.onclick = function(e) { if (e.target === m) m.remove(); };

        document.getElementById('pwaRReset').onclick = function() {
            try { localStorage.removeItem(cur.key); } catch(_e) {}
            showToast('Nom par défaut rétabli. Recharger la page pour l\'appliquer.');
            m.remove();
            if (onSave) onSave(null);
        };
        document.getElementById('pwaRSave').onclick = function() {
            var v = (input.value || '').trim();
            if (!v) { alert('Saisis un nom non vide.'); return; }
            try { localStorage.setItem(cur.key, v); } catch(_e) { alert('Echec sauvegarde locale.'); return; }
            m.remove();
            // Appliquer tout de suite (manifest + title + meta iOS) sans reload
            try { _applyCustomShortcutName(); } catch(_e) {}
            if (onSave) onSave(v);
            else {
                showToast('Nom enregistre et applique. (Si la carte est deja installee, desinstalle/reinstalle pour renommer l\'icone.)', 6000);
            }
        };
    }

    // ===== Intercepteur d'installation (Chrome/Edge/Samsung) =====
    // Capture beforeinstallprompt et affiche un bandeau d'install permanent
    // tant que l'app n'est pas installee. Sur iOS Safari (pas de prompt
    // natif), affiche des instructions manuelles.
    var _deferredInstallPrompt = null;

    function isPwaInstalled() {
        try {
            if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) return true;
            if (window.matchMedia && window.matchMedia('(display-mode: minimal-ui)').matches) return true;
            if (window.navigator && window.navigator.standalone === true) return true;  // iOS Safari
        } catch(_e) {}
        return false;
    }

    function isIosSafari() {
        var ua = navigator.userAgent || '';
        return /iPad|iPhone|iPod/.test(ua) && !window.MSStream && /Safari/.test(ua) && !/CriOS|FxiOS/.test(ua);
    }

    function ensureInstallBanner() {
        // Pas de bandeau si deja installe
        if (isPwaInstalled()) {
            var existing = document.getElementById('pwaInstallBanner');
            if (existing) existing.remove();
            return;
        }
        // Pas de bandeau si l'utilisateur l'a explicitement masque pour cette session
        try { if (sessionStorage.getItem('pwaInstallDismissed') === '1') return; } catch(_e) {}
        if (document.getElementById('pwaInstallBanner')) return;

        var b = document.createElement('div');
        b.id = 'pwaInstallBanner';
        b.style.cssText =
            'position:fixed !important;top:14px !important;left:50% !important;' +
            'transform:translateX(-50%);z-index:100040 !important;' +
            'display:flex;align-items:center;gap:8px;padding:8px 14px;' +
            'background:rgba(40,40,40,0.95);color:#fff;border-radius:24px;' +
            'box-shadow:0 4px 14px rgba(0,0,0,0.25);font:600 12px var(--sans,Segoe UI,sans-serif);' +
            'cursor:pointer;max-width:90vw;';
        b.innerHTML =
            '<span>Installer cette carte sur l\'ecran d\'accueil</span>' +
            '<button id="pwaInstallBtnGo" style="background:#27ae60;color:#fff;border:none;padding:5px 12px;border-radius:14px;font:600 11px var(--sans,Segoe UI,sans-serif);cursor:pointer;">Installer</button>' +
            '<button id="pwaInstallBtnClose" title="Masquer jusqu\'au prochain rechargement" style="background:none;color:#bbb;border:none;font-size:18px;cursor:pointer;padding:0 4px;line-height:1;">&times;</button>';
        (document.body || document.documentElement).appendChild(b);
        document.getElementById('pwaInstallBtnGo').onclick = function(e) {
            e.stopPropagation();
            b.remove();
            openInstallFlow();
        };
        document.getElementById('pwaInstallBtnClose').onclick = function(e) {
            e.stopPropagation();
            try { sessionStorage.setItem('pwaInstallDismissed', '1'); } catch(_e) {}
            b.remove();
        };
    }

    window.addEventListener('beforeinstallprompt', function(e) {
        e.preventDefault();
        _deferredInstallPrompt = e;
        console.log('[PWA] App installable (beforeinstallprompt capture)');
        ensureInstallBanner();
    });

    // Detecter la fin d'install + masquer le bandeau
    window.addEventListener('appinstalled', function() {
        console.log('[PWA] App installee');
        var b = document.getElementById('pwaInstallBanner');
        if (b) b.remove();
        showToast('Carte installee sur l\'ecran d\'accueil');
    });

    // Au load: afficher le bandeau si applicable (iOS Safari OU prompt deja capture)
    window.addEventListener('load', function() {
        setTimeout(function() {
            if (isPwaInstalled()) return;
            // Sur iOS Safari, pas de beforeinstallprompt mais on peut quand meme
            // proposer le banner avec instructions manuelles.
            if (isIosSafari() || _deferredInstallPrompt) {
                ensureInstallBanner();
            }
        }, 2500);
    });

    function openInstallFlow() {
        // Si deja installee, pas la peine de tout faire
        if (isPwaInstalled()) {
            showToast('App deja installee sur l\'ecran d\'accueil. Pour renommer, desinstalle d\'abord.', 6000);
            return;
        }
        // iOS: aucune install programmatique possible (Apple). On renomme (le
        // nom est applique au meta apple-mobile-web-app-title des la sauvegarde,
        // sans reload) puis on montre les instructions "Partager -> Sur l'ecran
        // d'accueil". PAS d'etape telechargement des fonds ici: sur iPhone un
        // pre-cache fait dans l'onglet Safari ne suit pas dans l'app installee.
        // Les fonds sont proposes a la 1re ouverture DEPUIS le raccourci (plus bas).
        if (isIosSafari()) {
            openRenameShortcutModal(function(newName) {
                showIosInstallModal();
            });
            return;
        }
        openRenameShortcutModal(function(newName) {
            // Apres le choix du nom: proposer de pre-charger les fonds Corse.
            openInstallTilesModal(function(tileChoice) {
                _proceedInstall(newName, tileChoice);
            });
        });
    }

    // Modale: proposer le telechargement des fonds de carte Corse a l'install.
    // 3 choix: leger (8-10, ~qq Mo) / complet (8-14, ~350 Mo) / plus tard.
    function openInstallTilesModal(onChoice) {
        var existing = document.getElementById('pwaInstallTilesModal');
        if (existing) existing.remove();
        var map = findLeafletMap();
        // Jeu deterministe: Satellite HD + Plan IGN J+1 (independant des
        // calques affiches). Estimations Corse entiere fixes.
        var lightMo = 10;   // sat + plan, 8-10
        var fullMo = 280;   // sat + plan, 8-14

        var m = document.createElement('div');
        m.id = 'pwaInstallTilesModal';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:100060;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        m.innerHTML =
            '<div style="background:#fff;border-radius:12px;max-width:460px;width:100%;padding:20px 24px;">' +
            '<h2 style="margin:0 0 6px;font-size:17px;color:var(--ink2,#5a3a1a);">Fonds de carte hors-ligne</h2>' +
            '<p style="margin:0 0 16px;font-size:12px;color:#666;line-height:1.5;">' +
            'Fonds de la Corse pour l\'usage hors-ligne. Une zone precise reste pre-cachable plus tard.</p>' +
            '<button id="pwaTilesLight" style="display:block;width:100%;text-align:left;background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:1px solid #d8cdb8;padding:11px 14px;border-radius:8px;cursor:pointer;font:600 13px var(--sans,Segoe UI,sans-serif);margin-bottom:8px;">' +
            'Leger — Satellite + Plan IGN <span style="color:var(--ink3,#8b7355);">(zooms 8-10, ~' + lightMo + ' Mo)</span><br>' +
            '<span style="font-weight:400;font-size:11px;color:#888;">Vue ile entiere + grands axes. Rapide.</span></button>' +
            '<button id="pwaTilesFull" style="display:block;width:100%;text-align:left;background:var(--prim,#8b4513);color:#fff;border:none;padding:11px 14px;border-radius:8px;cursor:pointer;font:600 13px var(--sans,Segoe UI,sans-serif);margin-bottom:8px;">' +
            'Complet — Satellite + Plan IGN J+1 <span style="opacity:.85;">(zooms 8-14, ~' + fullMo + ' Mo)</span><br>' +
            '<span style="font-weight:400;font-size:11px;opacity:.85;">Se reperer routes/chemins partout. ~10-15 min en 4G.</span></button>' +
            '<button id="pwaTilesNone" style="display:block;width:100%;text-align:left;background:#fff;color:var(--ink3,#8b7355);border:1px solid #e0d8c8;padding:10px 14px;border-radius:8px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">' +
            'Plus tard — installer sans telecharger</button>' +
            '</div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }
        function pick(choice) { m.remove(); onChoice(choice); }
        document.getElementById('pwaTilesLight').onclick = function() { pick('light'); };
        document.getElementById('pwaTilesFull').onclick = function() { pick('full'); };
        document.getElementById('pwaTilesNone').onclick = function() { pick('none'); };
        m.onclick = function(e) { if (e.target === m) pick('none'); };
    }

    // Procede a l'installation + lance le pre-cache Corse selon le choix.
    // Si le nom a change -> reload (manifest regenere) puis precache APRES reload
    // (sinon le reload tuerait le telechargement). Sinon install + precache direct.
    function _proceedInstall(newName, tileChoice) {
        // Demander le stockage persistant des l'install (PWA installee =
        // accorde sans prompt) pour proteger les fonds telecharges.
        _requestPersistentStorage(true);
        if (newName) {
            var cur = getCurrentCustomName();
            if (cur.name !== newName) {
                showToast('Rechargement pour appliquer le nom...');
                setTimeout(function() {
                    sessionStorage.setItem('pwaInstallAfterReload', '1');
                    if (tileChoice === 'light' || tileChoice === 'full') {
                        try { sessionStorage.setItem('pwaPrecacheChoice', tileChoice); } catch(_e) {}
                    }
                    location.reload();
                }, 600);
                return;
            }
        }
        // Pas de reload: install direct puis pre-cache Corse en parallele
        triggerInstall();
        if (tileChoice === 'light' || tileChoice === 'full') {
            setTimeout(function() { _startCorsePrecache(tileChoice); }, 1200);
        }
    }

    function triggerInstall() {
        if (_deferredInstallPrompt) {
            _deferredInstallPrompt.prompt();
            _deferredInstallPrompt.userChoice.then(function(choice) {
                console.log('[PWA] Install choice:', choice.outcome);
                if (choice.outcome === 'accepted') {
                    showToast('Raccourci installe');
                } else {
                    showToast('Installation annulée. Elle peut être relancée plus tard.');
                    // Le prompt natif est consomme une fois ; on le re-capturera
                    // si le browser redeclenche beforeinstallprompt
                }
                _deferredInstallPrompt = null;
            });
        } else if (isIosSafari()) {
            // Afficher modal d'instructions iOS
            showIosInstallModal();
        } else {
            showToast('Utilise le menu navigateur (3 points) : "Ajouter a l\'ecran d\'accueil"', 7000);
        }
    }

    function showIosInstallModal() {
        var m = document.createElement('div');
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:100060;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        (document.body || document.documentElement).appendChild(m);
        m.innerHTML =
            '<div style="background:#fff;border-radius:12px;max-width:380px;width:100%;padding:20px 24px;">' +
            '<h2 style="margin:0 0 10px;font-size:16px;color:var(--ink2,#5a3a1a);">Installer sur iPhone / iPad</h2>' +
            '<ol style="margin:0 0 14px;padding-left:22px;font-size:13px;line-height:1.7;color:#333;">' +
            '<li>Tape le bouton <strong>Partager</strong> en bas de Safari (carre avec fleche vers le haut)</li>' +
            '<li>Fais defiler et choisis <strong>Sur l\'ecran d\'accueil</strong></li>' +
            '<li>Confirme avec <strong>Ajouter</strong> en haut a droite</li>' +
            '</ol>' +
            '<div style="display:flex;justify-content:flex-end;">' +
            '<button id="pwaIosOk" style="background:var(--prim,#8b4513);color:#fff;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;">Compris</button>' +
            '</div>' +
            '</div>';
        m.onclick = function(e) { if (e.target === m) m.remove(); };
        document.getElementById('pwaIosOk').onclick = function() { m.remove(); };
    }

    // Si on a reload pour appliquer le nouveau nom, declencher l'install
    // avec un polling actif (jusqu'a 10s) pour attendre beforeinstallprompt.
    window.addEventListener('load', function() {
        try {
            if (sessionStorage.getItem('pwaInstallAfterReload') === '1') {
                sessionStorage.removeItem('pwaInstallAfterReload');
                showToast('Preparation de l\'installation...', 3000);
                _pollInstallPrompt();
            }
            // Reprise du pre-cache Corse choisi avant le reload (le download ne
            // pouvait pas survivre au reload, on le lance maintenant: SW actif).
            var pcChoice = sessionStorage.getItem('pwaPrecacheChoice');
            if (pcChoice === 'light' || pcChoice === 'full') {
                sessionStorage.removeItem('pwaPrecacheChoice');
                setTimeout(function() { _startCorsePrecache(pcChoice); }, 2500);
            }
        } catch(_e) {}
    });

    // Ouverte DEPUIS le raccourci installe (mode standalone) : proposer UNE
    // fois le telechargement des fonds hors-ligne. C'est le bon moment sur
    // iPhone: le pre-cache est alors stocke dans l'app installee (donc dispo
    // hors-ligne), contrairement a un pre-cache fait dans l'onglet Safari.
    // iOS uniquement (Android propose deja les fonds pendant l'install).
    // setTimeout direct (pwa-ui.js en defer -> DOM pret) et PAS 'load' : sur une
    // carte lourde 'load' arrive trop tard (apres toutes les tuiles).
    setTimeout(function() {
        if (!isPwaInstalled()) return;   // seulement si ouverte depuis le raccourci
        var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent || '')
            || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
        if (!isIOS) return;
        var K = 'pwaOfflineProposedStandalone';
        try { if (localStorage.getItem(K) === '1') return; } catch(_e) { return; }
        try { localStorage.setItem(K, '1'); } catch(_e) {}
        openInstallTilesModal(function(choice) {
            if (choice === 'light' || choice === 'full') _startCorsePrecache(choice);
        });
    }, 3500);

    function _pollInstallPrompt() {
        var maxWait = 10000;
        var interval = 300;
        var elapsed = 0;
        var poll = setInterval(function() {
            elapsed += interval;
            if (_deferredInstallPrompt) {
                clearInterval(poll);
                triggerInstall();
            } else if (elapsed >= maxWait) {
                clearInterval(poll);
                // Pas de prompt natif disponible apres 10s
                if (isPwaInstalled()) {
                    showToast('App deja installee sur l\'ecran d\'accueil.', 5000);
                } else if (isIosSafari()) {
                    showIosInstallModal();
                } else {
                    // Chrome / Android: afficher instructions manuelles
                    alert('L\'installation n\'a pas été proposée automatiquement.\n\n' +
                          'Pour installer à la main :\n' +
                          '1. Ouvrir le menu de Chrome (trois points en haut à droite)\n' +
                          '2. Choisir « Installer l\'application » ou « Ajouter à l\'écran d\'accueil »\n' +
                          '3. Confirmer avec le nom personnalisé');
                }
            }
        }, interval);
    }


    // ===== Affichage des points crees offline =====
    // Layer dedie pour les points en attente de sync. Visible immediatement
    // sur la carte avec un style distinctif (orange + bordure pointillee).
    // Nettoye au retour online apres reload des features Supabase.
    var _offlineLayer = null;

    function _ensureOfflineLayer() {
        if (_offlineLayer) return _offlineLayer;
        var map = findLeafletMap();
        if (!map) return null;
        _offlineLayer = L.layerGroup().addTo(map);
        return _offlineLayer;
    }

    // Restaure les markers offline depuis la queue IndexedDB au reload de la page.
    // Sans ça, les points en attente disparaissent visuellement apres rechargement
    // (ils restent dans la queue mais l'utilisateur ne les voit plus sur la carte).
    function restoreOfflineMarkersFromQueue() {
        var map = findLeafletMap();
        if (!map) {
            // Map pas encore prete: retry differé
            setTimeout(restoreOfflineMarkersFromQueue, 500);
            return;
        }
        dbAll().then(function(items) {
            if (!items || items.length === 0) return;
            var count = 0;
            items.forEach(function(it) {
                if (it.kind !== 'rest' || it.method !== 'POST') return;
                if (!/\/rest\/v1\/custom_features\b/.test(it.url)) return;
                try {
                    var body = it.bodySer && it.bodySer.type === 'string'
                        ? JSON.parse(it.bodySer.value) : null;
                    if (body && body.geometry) {
                        addOfflineFeatureToMap(body);
                        count++;
                    }
                } catch(e) {
                    console.warn('[PWA] Restoration marker offline echoue:', e);
                }
            });
            if (count > 0) {
                console.log('[PWA] ' + count + ' marker(s) offline restaure(s) depuis la queue');
            }
        }).catch(function(e) {
            console.warn('[PWA] dbAll echoue au reload:', e);
        });
    }

    function addOfflineFeatureToMap(body) {
        var map = findLeafletMap();
        var layer = _ensureOfflineLayer();
        if (!map || !layer) return;
        var g = body.geometry;
        var name = body.name || body.nom || 'Point en attente';
        var _ph = body.photo_url || body.photo_url2 || '';
        var _phHtml = _ph
            ? '<br><img src="' + escapeHtml(_ph) + '" alt="photo" style="max-width:180px;max-height:140px;border-radius:6px;margin-top:6px;display:block;" onerror="this.style.display=\'none\'">'
            : '';
        var labelHtml = '<span style="background:#f39c12;color:#fff;padding:2px 6px;border-radius:8px;font-size:10px;font-weight:600;">En attente</span> <strong>' + escapeHtml(name) + '</strong>' + _phHtml;

        if (g.type === 'Point' && g.coordinates) {
            var lat = g.coordinates[1], lon = g.coordinates[0];
            var icon = L.divIcon({
                className: 'pwa-offline-marker',
                html: '<div style="width:22px;height:22px;border-radius:50%;background:#f39c12;border:3px solid #fff;box-shadow:0 0 0 2px #f39c12,0 2px 6px rgba(0,0,0,0.4);position:relative;">' +
                      '<div style="position:absolute;top:-8px;right:-8px;width:14px;height:14px;border-radius:50%;background:#fff;color:#f39c12;font:bold 10px sans-serif;display:flex;align-items:center;justify-content:center;">⏱</div>' +
                      '</div>',
                iconSize: [22, 22],
                iconAnchor: [11, 11]
            });
            var marker = L.marker([lat, lon], { icon: icon, zIndexOffset: 9999 }).addTo(layer);
            marker.bindPopup(labelHtml + '<br><small style="color:#888;">Sera sync au retour reseau</small>');
        } else if (g.type === 'Polygon' && g.coordinates && g.coordinates[0]) {
            var latlngs = g.coordinates[0].map(function(c) { return [c[1], c[0]]; });
            var poly = L.polygon(latlngs, {
                color: '#f39c12', weight: 3, dashArray: '6,6', fillOpacity: 0.2
            }).addTo(layer);
            poly.bindPopup(labelHtml);
        } else if (g.type === 'LineString' && g.coordinates) {
            var lls = g.coordinates.map(function(c) { return [c[1], c[0]]; });
            var line = L.polyline(lls, {
                color: '#f39c12', weight: 4, dashArray: '6,6'
            }).addTo(layer);
            line.bindPopup(labelHtml);
        }
        console.log('[PWA] Point offline ajoute a la carte:', name);
    }

    function clearOfflineLayer() {
        if (_offlineLayer) {
            _offlineLayer.clearLayers();
        }
    }

    // Au sync reussi, nettoyer la couche offline + recharger les vraies features
    // Listener QUEUE_SYNCED deja en place plus haut, on l'enrichit.

    // ===== Toast notification =====
    function showToast(msg, dur) {
        dur = dur || 4000;
        var t = document.createElement('div');
        t.style.cssText =
            'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);' +
            'background:rgba(40,40,40,0.92);color:#fff;padding:10px 18px;' +
            'border-radius:22px;font:600 13px/1.3 var(--sans,Segoe UI,sans-serif);' +
            'box-shadow:0 4px 14px rgba(0,0,0,0.28);z-index:10600;' +
            'max-width:80vw;text-align:center;opacity:0;transition:opacity 0.25s;';
        t.textContent = msg;
        document.body.appendChild(t);
        setTimeout(function() { t.style.opacity = '1'; }, 20);
        setTimeout(function() {
            t.style.opacity = '0';
            setTimeout(function() { if (t.parentNode) t.parentNode.removeChild(t); }, 300);
        }, dur);
    }

    // ===== Modal detaille des modifs en attente =====
    function openQueueDetailsModal() {
        var existing = document.getElementById('pwaQueueModal');
        if (existing) { existing.remove(); return; }
        var m = document.createElement('div');
        m.id = 'pwaQueueModal';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:10500;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);

        m.innerHTML =
            '<div style="background:#fff;border-radius:10px;max-width:600px;width:100%;max-height:85vh;overflow:hidden;display:flex;flex-direction:column;padding:18px 22px;">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
            '<h2 style="margin:0;font-size:17px;color:var(--ink2,#5a3a1a);">Modifications en attente</h2>' +
            '<button id="pwaQClose" style="background:none;border:none;font-size:22px;cursor:pointer;color:var(--ink3,#8b7355);">&times;</button>' +
            '</div>' +
            '<div id="pwaQList" style="flex:1;overflow-y:auto;border:1px solid var(--tagbg,#f0ebe3);border-radius:6px;margin-bottom:10px;"></div>' +
            '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
            '<button id="pwaQRefresh" style="background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;">Rafraichir</button>' +
            '<button id="pwaQReplay" style="background:var(--prim,#8b4513);color:#fff;border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;">Tout synchroniser</button>' +
            '</div>' +
            '</div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }
        document.getElementById('pwaQClose').onclick = function() { m.remove(); };
        m.onclick = function(e) { if (e.target === m) m.remove(); };

        function refreshList() {
            dbAll().then(function(items) {
                var list = document.getElementById('pwaQList');
                if (!list) return;
                if (items.length === 0) {
                    list.innerHTML = '<div style="padding:30px 20px;text-align:center;color:#888;font-size:13px;">Aucune modification en attente</div>';
                    return;
                }
                var methodColor = { POST: '#27ae60', PATCH: '#2980b9', DELETE: '#c0392b' };
                list.innerHTML = items.map(function(it) {
                    var ago = humanAge(it.createdAt);
                    var tableMatch = /\/rest\/v1\/([^?]+)/.exec(it.url);
                    var table = tableMatch ? tableMatch[1] : '?';
                    var label = it.summary || ('Operation sur ' + table);
                    return '<div style="padding:10px 12px;border-bottom:1px solid var(--tagbg,#f0ebe3);display:flex;align-items:center;gap:10px;">' +
                        '<span style="background:' + (methodColor[it.method]||'#888') + ';color:#fff;font-size:10px;padding:3px 8px;border-radius:10px;font-weight:700;">' + it.method + '</span>' +
                        '<div style="flex:1;min-width:0;">' +
                        '<div style="font-size:13px;color:#333;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escapeHtml(label) + '</div>' +
                        '<div style="font-size:10px;color:#888;">' + escapeHtml(table) + ' • il y a ' + ago + (it.attempts > 0 ? ' • ' + it.attempts + ' tentative(s)' : '') + '</div>' +
                        '</div>' +
                        '<button data-del-id="' + it.id + '" title="Supprimer cette modif (sera perdue)" style="background:#fdf0ef;color:#c0392b;border:1px solid #f5c6c0;border-radius:4px;width:28px;height:28px;cursor:pointer;font-size:14px;line-height:1;">×</button>' +
                        '</div>';
                }).join('');
                list.querySelectorAll('button[data-del-id]').forEach(function(btn) {
                    btn.onclick = function() {
                        if (!confirm('Supprimer cette modification ? Elle sera perdue.')) return;
                        dbDel(parseInt(btn.dataset.delId)).then(refreshList).then(updateQueueBadge);
                    };
                });
            });
        }

        document.getElementById('pwaQRefresh').onclick = refreshList;
        document.getElementById('pwaQReplay').onclick = function() {
            if (isAppOffline()) { showToast('Pas de reseau (ou mode test actif)'); return; }
            document.getElementById('pwaQReplay').disabled = true;
            document.getElementById('pwaQReplay').textContent = 'Synchro...';
            replayQueue().then(function() {
                refreshList();
                showToast('Synchro terminee');
                var b = document.getElementById('pwaQReplay');
                if (b) { b.disabled = false; b.textContent = 'Tout synchroniser'; }
            });
        };

        refreshList();
    }

    function humanAge(ts) {
        var s = Math.round((Date.now() - ts) / 1000);
        if (s < 60) return s + ' s';
        var m = Math.round(s / 60);
        if (m < 60) return m + ' min';
        var h = Math.round(m / 60);
        if (h < 48) return h + ' h';
        return Math.round(h / 24) + ' j';
    }

    function escapeHtml(s) {
        if (s === null || s === undefined) return '';
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }


    // ===== API wrapper =====
    function getCacheStats() {
        return new Promise(function(resolve) {
            if (!navigator.serviceWorker.controller) { resolve(null); return; }
            var ch = new MessageChannel();
            ch.port1.onmessage = function(e) { resolve(e.data); };
            navigator.serviceWorker.controller.postMessage({ type: 'CACHE_STATS' }, [ch.port2]);
        });
    }

    function clearCache(wipeContext) {
        return new Promise(function(resolve) {
            if (!navigator.serviceWorker.controller) { resolve(false); return; }
            var ch = new MessageChannel();
            ch.port1.onmessage = function(e) { resolve(e.data && e.data.cleared); };
            navigator.serviceWorker.controller.postMessage(
                { type: 'CLEAR_CACHE', wipeContext: !!wipeContext }, [ch.port2]);
        });
    }

    // Requete generique au SW (resolue avec la reponse)
    function _swRequest(msg) {
        return new Promise(function(resolve) {
            if (!navigator.serviceWorker || !navigator.serviceWorker.controller) {
                resolve(null); return;
            }
            var ch = new MessageChannel();
            ch.port1.onmessage = function(e) { resolve(e.data); };
            try { navigator.serviceWorker.controller.postMessage(msg, [ch.port2]); }
            catch(_e) { resolve(null); }
        });
    }

    // Conversion tuile -> coords + bbox d'un batch (pour centrer la carte)
    function _tileToLon(x, z) { return x / Math.pow(2, z) * 360 - 180; }
    function _tileToLat(y, z) {
        var n = Math.PI - 2 * Math.PI * y / Math.pow(2, z);
        return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    }
    function _parseXYZ(u) {
        try {
            var url = new URL(u);
            if (/data\.geopf\.fr\/wmts/i.test(u)) {
                var z = null, x = null, y = null;
                url.searchParams.forEach(function(v, k) {
                    var kl = k.toLowerCase();
                    if (kl === 'tilematrix') z = parseInt(v, 10);
                    else if (kl === 'tilecol') x = parseInt(v, 10);
                    else if (kl === 'tilerow') y = parseInt(v, 10);
                });
                if (z != null && x != null && y != null) return { z: z, x: x, y: y };
                return null;
            }
            var m = url.pathname.match(/\/tile\/(\d+)\/(\d+)\/(\d+)\/?$/);
            if (m && /arcgisonline/i.test(u)) return { z: +m[1], y: +m[2], x: +m[3] };
            m = url.pathname.match(/\/(\d+)\/(\d+)\/(\d+)\.[a-z0-9]+$/i);
            if (m) return { z: +m[1], x: +m[2], y: +m[3] };
            return null;
        } catch (e) { return null; }
    }
    function _batchBounds(b) {
        if (typeof L === 'undefined') return null;
        if (b && b.kind === 'context') {
            return L.latLngBounds(
                [CORSE_BOUNDS.south, CORSE_BOUNDS.west],
                [CORSE_BOUNDS.north, CORSE_BOUNDS.east]);
        }
        var urls = (b && b.urls) || [];
        if (!urls.length) return null;
        var minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity, got = false;
        var step = Math.max(1, Math.ceil(urls.length / 4000));
        for (var i = 0; i < urls.length; i += step) {
            var t = _parseXYZ(urls[i]);
            if (!t) continue;
            var lo1 = _tileToLon(t.x, t.z), lo2 = _tileToLon(t.x + 1, t.z);
            var la1 = _tileToLat(t.y, t.z), la2 = _tileToLat(t.y + 1, t.z);
            minLon = Math.min(minLon, lo1, lo2); maxLon = Math.max(maxLon, lo1, lo2);
            minLat = Math.min(minLat, la1, la2); maxLat = Math.max(maxLat, la1, la2);
            got = true;
        }
        if (!got) return null;
        return L.latLngBounds([minLat, minLon], [maxLat, maxLon]);
    }

    // ===== Modal: gerer / supprimer les caches par DL lance =====
    // Liste chaque pre-cache lance par l'utilisateur (zone, communes, contexte
    // Corse...) + suppression selective. La suppression d'un batch n'efface
    // QUE ses tuiles non partagees avec un batch conserve.
    function openCacheManageModal() {
        var existing = document.getElementById('pwaCacheMgr');
        if (existing) { existing.remove(); return; }
        var m = document.createElement('div');
        m.id = 'pwaCacheMgr';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:100060;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        m.innerHTML =
            '<div style="background:#fff;border-radius:12px;max-width:520px;width:100%;max-height:88vh;display:flex;flex-direction:column;padding:20px 22px;">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">' +
            '<h2 style="margin:0;font-size:17px;color:var(--ink2,#5a3a1a);">Mes telechargements hors-ligne</h2>' +
            '<button id="pwaCMClose" style="background:none;border:none;font-size:22px;cursor:pointer;color:var(--ink3,#8b7355);">&times;</button>' +
            '</div>' +
            '<div id="pwaCMTotal" style="font-size:12px;color:var(--ink2,#5a3a1a);background:var(--pan,#faf7f2);border:1px solid var(--tagbg,#f0ebe3);border-radius:6px;padding:8px 10px;margin-bottom:10px;"></div>' +
            '<div id="pwaCMList" style="flex:1;overflow-y:auto;border:1px solid var(--tagbg,#f0ebe3);border-radius:6px;padding:6px;min-height:120px;max-height:48vh;font-size:13px;">Chargement...</div>' +
            '<div style="display:flex;gap:8px;justify-content:space-between;margin-top:12px;flex-wrap:wrap;">' +
            '<button id="pwaCMWipeAll" style="background:#fff;color:#c0392b;border:1px solid #e8a8a0;padding:8px 12px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Tout supprimer</button>' +
            '<div style="display:flex;gap:8px;">' +
            '<button id="pwaCMCancel" style="background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);">Fermer</button>' +
            '<button id="pwaCMDelete" style="background:var(--prim,#8b4513);color:#fff;border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font:600 12px var(--sans,Segoe UI,sans-serif);" disabled>Supprimer la selection</button>' +
            '</div></div></div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }
        var listEl = m.querySelector('#pwaCMList');
        var delBtn = m.querySelector('#pwaCMDelete');
        function close() { m.remove(); }
        m.querySelector('#pwaCMClose').onclick = close;
        m.querySelector('#pwaCMCancel').onclick = close;
        m.onclick = function(e) { if (e.target === m) close(); };

        function refresh() {
            dbBatchAll().then(function(batches) {
                batches.sort(function(a, b) { return (b.date || 0) - (a.date || 0); });
                var totEl = m.querySelector('#pwaCMTotal');
                var totCount = batches.reduce(function(s, b) { return s + (b.count || 0); }, 0);
                if (totEl) {
                    totEl.innerHTML = '<strong>' + batches.length + ' telechargement(s)</strong> · ' +
                        totCount + ' elements · ~' + (totCount * 0.04).toFixed(0) + ' Mo (estime)';
                }
                if (batches.length === 0) {
                    listEl.innerHTML = '<div style="color:#999;font-style:italic;padding:10px;text-align:center;">Aucun telechargement enregistre.</div>';
                    if (totEl) totEl.innerHTML = 'Aucun telechargement hors-ligne enregistre.';
                    delBtn.disabled = true;
                    return;
                }
                listEl.innerHTML = batches.map(function(b) {
                    var mo = ((b.count || 0) * 0.04).toFixed(b.count > 250 ? 0 : 1);
                    var dt = b.date ? new Date(b.date).toLocaleDateString('fr-FR') +
                        ' ' + new Date(b.date).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '';
                    return '<div style="display:flex;align-items:center;gap:8px;padding:8px 6px;border-bottom:1px solid var(--pan,#f4efe7);">' +
                        '<label style="display:flex;align-items:center;gap:10px;flex:1;cursor:pointer;">' +
                        '<input type="checkbox" class="pwaCMcb" data-id="' + b.id + '">' +
                        '<span style="flex:1;">' +
                        '<strong>' + escapeHtml(b.label || b.id) + '</strong>' +
                        (b.kind === 'context' ? ' <span style="color:#16a085;font-size:10px;">(contexte, preserve au vidage)</span>' : '') +
                        '<br><span style="color:#999;font-size:11px;">' + (b.count || 0) + ' elements · ~' + mo + ' Mo · ' + dt + '</span>' +
                        '</span></label>' +
                        '<button class="pwaCMfocus" data-id="' + b.id + '" style="flex:none;background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;border-radius:6px;padding:6px 10px;font:600 11px Segoe UI;cursor:pointer;">Centrer</button>' +
                        '</div>';
                }).join('');
                listEl.querySelectorAll('input.pwaCMcb').forEach(function(cb) {
                    cb.onchange = function() {
                        delBtn.disabled = listEl.querySelectorAll('input.pwaCMcb:checked').length === 0;
                    };
                });
                listEl.querySelectorAll('button.pwaCMfocus').forEach(function(fb) {
                    fb.onclick = function() {
                        var b = batches.filter(function(x) { return x.id === fb.dataset.id; })[0];
                        if (!b) return;
                        var bnds = _batchBounds(b);
                        if (!bnds) { showToast('Zone indeterminee pour ce telechargement.', 4000); return; }
                        var mp = findLeafletMap();
                        if (!mp) { showToast('Carte non detectee.', 3000); return; }
                        close();
                        try { mp.fitBounds(bnds, { padding: [40, 40] }); } catch(_e) {}
                    };
                });
                delBtn.disabled = true;
            });
        }
        refresh();

        delBtn.onclick = function() {
            var ids = [];
            listEl.querySelectorAll('input.pwaCMcb:checked').forEach(function(cb) { ids.push(cb.dataset.id); });
            if (ids.length === 0) return;
            delBtn.disabled = true;
            delBtn.textContent = 'Suppression...';
            dbBatchAll().then(function(batches) {
                var sel = {}; ids.forEach(function(i) { sel[i] = true; });
                var selected = batches.filter(function(b) { return sel[b.id]; });
                var kept = batches.filter(function(b) { return !sel[b.id]; });
                // URLs a conserver = union des batches NON selectionnes (tuiles)
                var keepSet = {};
                kept.forEach(function(b) {
                    if (b.kind !== 'context' && b.urls) b.urls.forEach(function(u) { keepSet[u] = 1; });
                });
                // URLs a supprimer = (selectionnes tuiles) - keepSet
                var delSet = {};
                var hasContextSel = false;
                selected.forEach(function(b) {
                    if (b.kind === 'context') { hasContextSel = true; return; }
                    (b.urls || []).forEach(function(u) { if (!keepSet[u]) delSet[u] = 1; });
                });
                var delUrls = Object.keys(delSet);
                var ops = [];
                if (delUrls.length) ops.push(_swRequest({ type: 'DELETE_URLS', urls: delUrls }));
                if (hasContextSel) {
                    ops.push(_swRequest({ type: 'DELETE_CACHES', keys: ['context'] }));
                    _setCorseContextLevel('');
                }
                Promise.all(ops).then(function() {
                    return Promise.all(selected.map(function(b) { return dbBatchDel(b.id); }));
                }).then(function() {
                    return dbBatchAll();
                }).then(function(remaining) {
                    // Plus aucun telechargement -> retirer le contour de zone
                    // (il vient du localStorage, independant du cache).
                    if (!remaining || remaining.length === 0) {
                        try { clearStoredZone(); } catch(_e) {}
                        try { hidePrecachedZoneOnMap(); } catch(_e) {}
                    }
                    showToast(selected.length + ' telechargement(s) supprime(s)'
                        + (delUrls.length ? ' (' + delUrls.length + ' tuiles)' : ''), 5000);
                    delBtn.textContent = 'Supprimer la selection';
                    refresh();
                });
            });
        };

        m.querySelector('#pwaCMWipeAll').onclick = function() {
            if (!confirm('Tout supprimer: TOUS les caches (tuiles, contexte Corse, photos, donnees). La carte ne sera plus disponible hors-ligne tant qu\'elle n\'est pas rechargee en ligne. Continuer ?')) return;
            clearCache(true).then(function() {
                _setCorseContextLevel('');
                // Retirer le contour de zone (localStorage, hors cache)
                try { clearStoredZone(); } catch(_e) {}
                try { hidePrecachedZoneOnMap(); } catch(_e) {}
                return dbBatchAll();
            }).then(function(batches) {
                return Promise.all(batches.map(function(b) { return dbBatchDel(b.id); }));
            }).then(function() {
                showToast('Tous les caches supprimes.', 5000);
                close();
            });
        };
    }

    // ============================================================
    //  ENREGISTREMENT DE PARCOURS DE MARCHE (GPS track)
    //  Client pur, hors-ligne. Multi-parcours, GPX, Wake Lock,
    //  pause/reprise, stats, persistance incrementale + reprise.
    // ============================================================
    var _trk = null;            // parcours actif en memoire
    var _trkWatch = null;       // id watchPosition
    var _trkPoly = null;        // polyline live
    var _trkWake = null;        // WakeLockSentinel
    var _trkWakeOk = false;     // verrou ecran reellement actif ?
    var _trkWakeWarned = false; // avertissement deja affiche ?
    var _trkSaveCount = 0;      // throttle persistance
    var _trkTick = null;        // interval maj widget
    var _trkLastTickTs = 0;     // pour cumuler la duree active

    function _trkHaversine(aLat, aLon, bLat, bLon) {
        var R = 6371000, toR = Math.PI / 180;
        var dLat = (bLat - aLat) * toR, dLon = (bLon - aLon) * toR;
        var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(aLat * toR) * Math.cos(bLat * toR) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
        return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
    }
    function _trkFmtDist(m) {
        return m >= 1000 ? (m / 1000).toFixed(2) + ' km' : Math.round(m) + ' m';
    }
    function _trkFmtDur(ms) {
        var s = Math.floor(ms / 1000);
        var h = Math.floor(s / 3600), mn = Math.floor((s % 3600) / 60), se = s % 60;
        return (h > 0 ? h + 'h' : '') + (mn < 10 && h > 0 ? '0' : '') + mn + 'm'
            + (se < 10 ? '0' : '') + se + 's';
    }

    function _trkWakeWarn() {
        if (_trkWakeWarned) return;
        _trkWakeWarned = true;
        showToast('Verrou ecran indisponible: regler le delai de mise en veille du '
            + 'telephone sur long/jamais et desactiver l\'economie de batterie '
            + 'pendant l\'enregistrement (sinon verrouillage auto -> GPS suspendu).', 9000);
    }
    function _trkAcquireWake() {
        if (!(navigator.wakeLock && navigator.wakeLock.request)) {
            _trkWakeOk = false;
            if (_trk && _trk.status === 'recording') _trkWakeWarn();
            return;
        }
        try {
            navigator.wakeLock.request('screen').then(function(s) {
                _trkWake = s;
                _trkWakeOk = true;
                s.addEventListener('release', function() {
                    _trkWake = null;
                    _trkWakeOk = false;
                    // Release systeme (economie batterie...) : re-tenter si
                    // l'enregistrement continue et la page est visible.
                    if (_trk && _trk.status === 'recording'
                        && document.visibilityState === 'visible') {
                        setTimeout(_trkAcquireWake, 1500);
                    }
                });
            }).catch(function() {
                _trkWakeOk = false;
                if (_trk && _trk.status === 'recording') _trkWakeWarn();
            });
        } catch(_e) {
            _trkWakeOk = false;
        }
    }
    function _trkReleaseWake() {
        try { if (_trkWake) { _trkWake.release(); _trkWake = null; } } catch(_e) {}
    }
    document.addEventListener('visibilitychange', function() {
        // Le Wake Lock est libere quand la page passe en arriere-plan:
        // le re-acquerir au retour si un enregistrement est en cours.
        if (document.visibilityState === 'visible' && _trk && _trk.status === 'recording') {
            _trkAcquireWake();
        }
    });

    function _trkPersist(force) {
        if (!_trk) return;
        _trkSaveCount++;
        if (!force && _trkSaveCount % 8 !== 0) return;  // throttle (~1 sur 8 points)
        dbTrackPut(_trk).catch(function(e) { console.warn('[Track] persist:', e); });
    }

    function _trkEnsurePoly() {
        var map = findLeafletMap();
        if (!map) return null;
        if (!_trkPoly) {
            _trkPoly = L.polyline([], {
                color: '#e74c3c', weight: 5, opacity: 0.9, lineJoin: 'round'
            }).addTo(map);
        }
        return _trkPoly;
    }

    function _trkOnPos(pos) {
        if (!_trk || _trk.status !== 'recording') return;
        var c = pos.coords;
        if (c.accuracy == null || c.accuracy > 40) return;  // point trop imprecis
        var now = Date.now();
        var pts = _trk.points;
        var last = pts.length ? pts[pts.length - 1] : null;
        if (last) {
            var d = _trkHaversine(last.lat, last.lon, c.latitude, c.longitude);
            var dt = (now - last.t) / 1000;
            // Filtre jitter immobile + saut GPS aberrant (>45 m/s)
            if (d < Math.max(3, c.accuracy * 0.5)) { _trk._lastSeen = now; return; }
            if (dt > 0 && d / dt > 45) return;
            _trk.distance += d;
        }
        pts.push({
            lat: c.latitude, lon: c.longitude, t: now,
            alt: (c.altitude != null ? Math.round(c.altitude) : null),
            acc: Math.round(c.accuracy)
        });
        // Denivele positif (seuil anti-bruit 2 m)
        if (last && last.alt != null && c.altitude != null) {
            var da = c.altitude - last.alt;
            if (da > 2) _trk.gain = (_trk.gain || 0) + da;
        }
        var poly = _trkEnsurePoly();
        if (poly) poly.addLatLng([c.latitude, c.longitude]);
        _trkPersist(false);
    }

    function _trkOnErr(e) {
        console.warn('[Track] geoloc error:', e && e.message);
    }

    function _trkStartWatch() {
        if (!navigator.geolocation) {
            showToast('Geolocalisation indisponible sur cet appareil.', 5000);
            return false;
        }
        _trkWatch = navigator.geolocation.watchPosition(_trkOnPos, _trkOnErr, {
            enableHighAccuracy: true, maximumAge: 0, timeout: 30000
        });
        return true;
    }
    function _trkStopWatch() {
        if (_trkWatch != null) {
            try { navigator.geolocation.clearWatch(_trkWatch); } catch(_e) {}
            _trkWatch = null;
        }
    }

    function _trkStart() {
        if (_trk && _trk.status !== 'done') {
            showToast('Un parcours est deja en cours.', 4000);
            return;
        }
        var d = new Date();
        _trk = {
            id: 'trk-' + d.getTime(),
            name: 'Parcours du ' + d.toLocaleDateString('fr-FR') + ' '
                + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
            startedAt: d.getTime(), endedAt: null,
            points: [], distance: 0, gain: 0,
            activeMs: 0, status: 'recording'
        };
        _trkLastTickTs = Date.now();
        if (!_trkStartWatch()) { _trk = null; return; }
        _trkAcquireWake();
        _trkPoly = null;
        _trkShowWidget();
        _trkStartTick();
        _trkPersist(true);
        showToast('Enregistrement du parcours demarre. Ecran maintenu allume.', 4000);
    }
    function _trkPause() {
        if (!_trk || _trk.status !== 'recording') return;
        _trk.activeMs += Date.now() - _trkLastTickTs;
        _trk.status = 'paused';
        _trkStopWatch();
        _trkReleaseWake();
        _trkExitEco();
        _trkUpdateWidget();
        _trkPersist(true);
    }
    function _trkResume() {
        if (!_trk || _trk.status !== 'paused') return;
        _trk.status = 'recording';
        _trkLastTickTs = Date.now();
        _trkStartWatch();
        _trkAcquireWake();
        _trkUpdateWidget();
        _trkPersist(true);
    }
    function _trkStop() {
        if (!_trk) return;
        if (_trk.status === 'recording') _trk.activeMs += Date.now() - _trkLastTickTs;
        _trk.status = 'done';
        _trk.endedAt = Date.now();
        _trkStopWatch();
        _trkReleaseWake();
        _trkExitEco();
        _trkStopTick();
        var saved = _trk;
        _trkPersist(true);
        _trkHideWidget();
        if (_trkPoly) { try { findLeafletMap().removeLayer(_trkPoly); } catch(_e) {} _trkPoly = null; }
        _trk = null;
        showToast('Parcours enregistre: ' + _trkFmtDist(saved.distance)
            + ' en ' + _trkFmtDur(saved.activeMs) + '.', 6000);
        _trkOpenManager(saved.id);
    }

    function _trkActiveDuration() {
        if (!_trk) return 0;
        return _trk.activeMs + (_trk.status === 'recording'
            ? (Date.now() - _trkLastTickTs) : 0);
    }

    // --- Widget enregistreur flottant ---
    function _trkShowWidget() {
        _trkHideWidget();
        if (!document.getElementById('pwaGeoSpinStyle')) {
            var st = document.createElement('style');
            st.id = 'pwaGeoSpinStyle';
            st.textContent = '@keyframes pwaGeoSpin{to{transform:rotate(360deg)}}';
            document.head.appendChild(st);
        }
        var w = document.createElement('div');
        w.id = 'pwaTrkWidget';
        w.style.cssText =
            'position:fixed !important;top:12px !important;left:50% !important;' +
            'transform:translateX(-50%);z-index:100075 !important;' +
            'background:rgba(30,30,30,0.96);color:#fff;border-radius:14px;' +
            'box-shadow:0 4px 16px rgba(0,0,0,0.35);font:600 12px var(--sans,Segoe UI,sans-serif);' +
            'padding:8px 12px;display:flex;align-items:center;justify-content:center;' +
            'flex-wrap:wrap;gap:8px 10px;max-width:94vw;box-sizing:border-box;';
        (document.body || document.documentElement).appendChild(w);
        _trkUpdateWidget();
    }
    function _trkUpdateWidget() {
        var w = document.getElementById('pwaTrkWidget');
        if (!w || !_trk) return;
        var rec = _trk.status === 'recording';
        var dur = _trkActiveDuration();
        var dist = _trk.distance || 0;
        var spd = dur > 0 ? (dist / (dur / 1000)) * 3.6 : 0;  // km/h moyen
        w.innerHTML =
            '<span style="display:inline-flex;align-items:center;gap:6px;">' +
            '<span style="width:10px;height:10px;border-radius:50%;background:' +
            (rec ? '#e74c3c' : '#f39c12') + ';' + (rec ? 'animation:pwaGeoSpin 1.4s linear infinite;' : '') + '"></span>' +
            (rec ? 'Enregistrement' : 'En pause') + '</span>' +
            '<span>' + _trkFmtDist(dist) + '</span>' +
            '<span>' + _trkFmtDur(dur) + '</span>' +
            '<span>' + spd.toFixed(1) + ' km/h</span>' +
            (rec
                ? '<button id="pwaTrkPause" style="background:#f39c12;color:#fff;border:none;border-radius:8px;padding:5px 10px;font:600 11px Segoe UI;cursor:pointer;">Pause</button>'
                : '<button id="pwaTrkResume" style="background:#27ae60;color:#fff;border:none;border-radius:8px;padding:5px 10px;font:600 11px Segoe UI;cursor:pointer;">Reprendre</button>') +
            (rec ? '<button id="pwaTrkEco" style="background:#34495e;color:#fff;border:none;border-radius:8px;padding:5px 10px;font:600 11px Segoe UI;cursor:pointer;">Veille eco</button>' : '') +
            '<button id="pwaTrkStop" style="background:#c0392b;color:#fff;border:none;border-radius:8px;padding:5px 10px;font:600 11px Segoe UI;cursor:pointer;">Arreter</button>';
        var pb = document.getElementById('pwaTrkPause');
        if (pb) pb.onclick = _trkPause;
        var rb = document.getElementById('pwaTrkResume');
        if (rb) rb.onclick = _trkResume;
        var eb = document.getElementById('pwaTrkEco');
        if (eb) eb.onclick = _trkEnterEco;
        var sb = document.getElementById('pwaTrkStop');
        if (sb) sb.onclick = function() {
            if (confirm('Arreter et enregistrer ce parcours ?')) _trkStop();
        };
    }

    // ===== Mode veille eco: ecran quasi-noir (OLED ~= eteint) =====
    // L'enregistrement continue dessous (watch + Wake Lock inchanges). Sur
    // ecran OLED/AMOLED le noir consomme quasi rien. Tap = retour a la carte.
    var _trkEcoEl = null;
    function _trkEnterEco() {
        if (_trkEcoEl) return;
        _trkEcoEl = document.createElement('div');
        _trkEcoEl.id = 'pwaTrkEco';
        _trkEcoEl.style.cssText =
            'position:fixed !important;inset:0 !important;z-index:2000000 !important;' +
            'background:#000 !important;color:#1c1c1c;' +
            'display:flex;flex-direction:column;align-items:center;justify-content:center;' +
            'gap:18px;font:600 13px var(--sans,Segoe UI,sans-serif);-webkit-tap-highlight-color:transparent;' +
            'user-select:none;text-align:center;';
        _trkEcoEl.innerHTML =
            '<div id="pwaTrkEcoTxt" style="color:#222;font-size:15px;line-height:2;"></div>' +
            '<div id="pwaTrkEcoSlide" style="position:relative;width:78vw;max-width:320px;' +
            'height:54px;border-radius:27px;background:#0e0e0e;border:1px solid #1c1c1c;' +
            'overflow:hidden;touch-action:none;">' +
            '<div style="position:absolute;inset:0;display:flex;align-items:center;' +
            'justify-content:center;color:#2a2a2a;font:600 12px Segoe UI;letter-spacing:1px;">' +
            'Glisser pour revenir &gt;&gt;&gt;</div>' +
            '<div id="pwaTrkEcoKnob" style="position:absolute;left:3px;top:3px;width:46px;' +
            'height:46px;border-radius:50%;background:#262626;color:#555;display:flex;' +
            'align-items:center;justify-content:center;font:700 18px Segoe UI;">&#9654;</div>' +
            '</div>';
        // Sortie par GLISSEMENT du curseur d'un bord a l'autre (deverrouillage).
        // Doit DEMARRER sur le curseur + glisser en continu jusqu'au bout:
        // un effleurement / contact en poche ne peut pas le declencher.
        var _drag = false, _grab = 0;
        function _slideEls() {
            return {
                tr: _trkEcoEl.querySelector('#pwaTrkEcoSlide'),
                kn: _trkEcoEl.querySelector('#pwaTrkEcoKnob')
            };
        }
        function _maxX() {
            var e = _slideEls();
            return e.tr ? (e.tr.offsetWidth - e.kn.offsetWidth - 6) : 0;
        }
        function _setKnob(x) {
            var e = _slideEls();
            if (e.kn) e.kn.style.left = x + 'px';
        }
        function _resetKnob() {
            var e = _slideEls();
            if (e.kn) {
                e.kn.style.transition = 'left .2s';
                e.kn.style.left = '3px';
                setTimeout(function() { if (e.kn) e.kn.style.transition = ''; }, 220);
            }
        }
        function _pStart(clientX, target) {
            var e = _slideEls();
            if (!e.kn || (target !== e.kn && !e.kn.contains(target))) return;
            _drag = true;
            _grab = clientX - parseFloat(e.kn.style.left || '3');
        }
        function _pMove(clientX) {
            if (!_drag) return;
            var mx = _maxX();
            var x = Math.max(3, Math.min(mx, clientX - _grab));
            _setKnob(x);
            if (x >= mx - 2) { _drag = false; _trkExitEco(); }
        }
        function _pEnd() {
            if (_drag) { _drag = false; _resetKnob(); }
        }
        _trkEcoEl.addEventListener('touchstart', function(e) {
            e.preventDefault();
            var t = e.touches && e.touches[0];
            if (t) _pStart(t.clientX, e.target);
        }, { passive: false });
        _trkEcoEl.addEventListener('touchmove', function(e) {
            e.preventDefault();
            var t = e.touches && e.touches[0];
            if (t) _pMove(t.clientX);
        }, { passive: false });
        _trkEcoEl.addEventListener('touchend', _pEnd);
        _trkEcoEl.addEventListener('touchcancel', _pEnd);
        _trkEcoEl.addEventListener('mousedown', function(e) { _pStart(e.clientX, e.target); });
        _trkEcoEl.addEventListener('mousemove', function(e) { _pMove(e.clientX); });
        _trkEcoEl.addEventListener('mouseup', _pEnd);
        _trkEcoEl.addEventListener('mouseleave', _pEnd);
        (document.body || document.documentElement).appendChild(_trkEcoEl);
        // Plein ecran: masque la barre d'URL / chrome du navigateur.
        // Le clic sur "Veille eco" est un geste utilisateur -> autorise.
        try {
            var rfs = _trkEcoEl.requestFullscreen || _trkEcoEl.webkitRequestFullscreen
                || _trkEcoEl.mozRequestFullScreen || _trkEcoEl.msRequestFullscreen;
            if (rfs) { var p = rfs.call(_trkEcoEl); if (p && p.catch) p.catch(function(){}); }
        } catch(_e) {}
        _trkAcquireWake();           // s'assurer que l'ecran reste alloue
        _trkUpdateEco();
        showToast('Veille eco: ecran noir, glisser le curseur pour revenir.', 4000);
    }
    function _trkExitEco() {
        try {
            var d = document;
            if (d.fullscreenElement || d.webkitFullscreenElement || d.mozFullScreenElement) {
                var efs = d.exitFullscreen || d.webkitExitFullscreen
                    || d.mozCancelFullScreen || d.msExitFullscreen;
                if (efs) { var pe = efs.call(d); if (pe && pe.catch) pe.catch(function(){}); }
            }
        } catch(_e) {}
        if (_trkEcoEl && _trkEcoEl.parentNode) _trkEcoEl.parentNode.removeChild(_trkEcoEl);
        _trkEcoEl = null;
    }
    function _trkUpdateEco() {
        if (!_trkEcoEl || !_trk) return;
        var t = document.getElementById('pwaTrkEcoTxt');
        if (!t) return;
        var dur = _trkActiveDuration();
        var dist = _trk.distance || 0;
        t.innerHTML = (_trk.status === 'recording' ? 'Enregistrement' : 'En pause')
            + '<br>' + _trkFmtDist(dist) + '<br>' + _trkFmtDur(dur)
            + (_trkWakeOk ? ''
               : '<br><span style="color:#5a2a00;font-size:11px;">verrou ecran inactif '
                 + '— risque de mise en veille auto</span>');
    }
    function _trkHideWidget() {
        var w = document.getElementById('pwaTrkWidget');
        if (w && w.parentNode) w.parentNode.removeChild(w);
    }
    function _trkStartTick() {
        _trkStopTick();
        _trkTick = setInterval(function() {
            _trkUpdateWidget();
            _trkUpdateEco();
        }, 1000);
    }
    function _trkStopTick() {
        if (_trkTick) { clearInterval(_trkTick); _trkTick = null; }
    }

    // --- Affichage d'un parcours sauvegarde sur la carte ---
    var _trkViewLayer = null;
    function _trkViewOnMap(track) {
        var map = findLeafletMap();
        if (!map || !track || !track.points || track.points.length < 2) {
            showToast('Parcours vide ou carte indisponible.', 4000);
            return;
        }
        if (_trkViewLayer) { try { map.removeLayer(_trkViewLayer); } catch(_e) {} }
        var latlngs = track.points.map(function(p) { return [p.lat, p.lon]; });
        _trkViewLayer = L.polyline(latlngs, {
            color: '#8e44ad', weight: 5, opacity: 0.9
        }).addTo(map);
        try { map.fitBounds(_trkViewLayer.getBounds(), { padding: [40, 40] }); } catch(_e) {}
    }

    // --- Export GPX ---
    function _trkExportGpx(track) {
        if (!track || !track.points || !track.points.length) {
            showToast('Parcours vide.', 3000); return;
        }
        var esc = function(s) {
            return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        };
        var gpx = '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<gpx version="1.1" creator="Toponymie Corse" xmlns="http://www.topografix.com/GPX/1/1">\n' +
            '<trk><name>' + esc(track.name) + '</name><trkseg>\n';
        track.points.forEach(function(p) {
            gpx += '<trkpt lat="' + p.lat + '" lon="' + p.lon + '">'
                + (p.alt != null ? '<ele>' + p.alt + '</ele>' : '')
                + '<time>' + new Date(p.t).toISOString() + '</time></trkpt>\n';
        });
        gpx += '</trkseg></trk></gpx>\n';
        var blob = new Blob([gpx], { type: 'application/gpx+xml' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = (track.name || 'parcours').replace(/[^\w\- ]+/g, '_') + '.gpx';
        document.body.appendChild(a);
        a.click();
        setTimeout(function() {
            URL.revokeObjectURL(a.href);
            if (a.parentNode) a.parentNode.removeChild(a);
        }, 1500);
    }

    // --- Partage du parcours sur la carte collaborative (Supabase) ---
    // Le parcours devient un custom_features de type 'polyline' (LineString),
    // visible par tous les utilisateurs de cette carte. Passe par le wrapper
    // fetch: hors-ligne -> mis en file et synchronise au retour reseau.
    function _trkSimplify(points, maxN) {
        if (!points || points.length <= maxN) return points || [];
        var step = Math.ceil(points.length / maxN);
        var out = [];
        for (var i = 0; i < points.length; i += step) out.push(points[i]);
        if (out[out.length - 1] !== points[points.length - 1]) {
            out.push(points[points.length - 1]);
        }
        return out;
    }
    function _trkShare(track, done) {
        if (!track || !track.points || track.points.length < 2) {
            showToast('Parcours trop court pour etre partage.', 4000);
            return;
        }
        var SU = window.SUPABASE_URL, SK = window.SUPABASE_KEY;
        if (!SU || !SK) {
            showToast('Partage indisponible (configuration Supabase absente).', 5000);
            return;
        }
        if (track.shared) {
            if (!confirm('Ce parcours a deja ete partage. Le partager a nouveau (doublon) ?')) return;
        } else if (!confirm('Partager ce parcours sur la carte collaborative ?\n\n'
                + track.name + '\n' + _trkFmtDist(track.distance || 0)
                + ' · ' + _trkFmtDur(track.activeMs || 0)
                + '\n\nVisible par tous les utilisateurs de cette carte.')) {
            return;
        }
        var pts = _trkSimplify(track.points, 1500);
        var coords = pts.map(function(p) { return [p.lon, p.lat]; });
        var desc = 'Parcours GPS · ' + _trkFmtDist(track.distance || 0)
            + ' · ' + _trkFmtDur(track.activeMs || 0)
            + (track.gain ? ' · D+ ' + Math.round(track.gain) + ' m' : '')
            + ' · ' + (track.points.length) + ' points'
            + ' · ' + new Date(track.startedAt || Date.now()).toLocaleDateString('fr-FR');
        var body = {
            projet_id: (window.DRAWING_PROJET_ID || window.PROJET_ID || null),
            feature_type: 'polyline',
            geometry: { type: 'LineString', coordinates: coords },
            name: track.name,
            description: desc,
            category: 'Parcours',
            color: '#e67e22',
            auteur: (window.CONTRIBUTEUR || window.contributeurActuel || 'Parcours GPS')
        };
        try {
            if (typeof window._mapHash === 'function') {
                body.created_on_carte_hash = window._mapHash();
            }
        } catch(_e) {}
        showToast('Envoi du parcours...', 3000);
        fetch(SU + '/rest/v1/custom_features', {
            method: 'POST',
            headers: {
                'apikey': SK, 'Authorization': 'Bearer ' + SK,
                'Content-Type': 'application/json', 'Prefer': 'return=minimal'
            },
            body: JSON.stringify(body)
        }).then(function(r) {
            if (r && (r.ok || r.status === 201 || r.status === 204)) {
                track.shared = true;
                dbTrackPut(track);
                showToast('Parcours partage sur la carte.', 5000);
                if (typeof window.loadCustomFeatures === 'function') {
                    setTimeout(function() { window.loadCustomFeatures(); }, 600);
                }
            } else if (r && r.status === 202) {
                // wrapper offline: mis en file
                track.shared = true;
                dbTrackPut(track);
                showToast('Hors-ligne: parcours mis en file, partage au retour reseau.', 6000);
            } else {
                showToast('Echec du partage (HTTP ' + (r ? r.status: '?') + ').', 6000);
            }
            if (typeof done === 'function') done();
        }).catch(function(e) {
            showToast('Echec du partage: ' + (e && e.message ? e.message: 'erreur reseau'), 6000);
        });
    }

    // --- Modale gestion des parcours ---
    function _trkOpenManager(highlightId) {
        var existing = document.getElementById('pwaTrkMgr');
        if (existing) existing.remove();
        var m = document.createElement('div');
        m.id = 'pwaTrkMgr';
        m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:100060;' +
            'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
        (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
        m.innerHTML =
            '<div style="background:#fff;border-radius:12px;max-width:540px;width:100%;max-height:88vh;display:flex;flex-direction:column;padding:20px 22px;">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
            '<h2 style="margin:0;font-size:17px;color:var(--ink2,#5a3a1a);">Mes parcours</h2>' +
            '<button id="pwaTrkClose" style="background:none;border:none;font-size:22px;cursor:pointer;color:var(--ink3,#8b7355);">&times;</button>' +
            '</div>' +
            '<button id="pwaTrkNew" style="background:var(--prim,#8b4513);color:#fff;border:none;padding:10px 14px;border-radius:8px;cursor:pointer;font:600 13px Segoe UI;margin-bottom:12px;">Demarrer un nouveau parcours</button>' +
            '<div id="pwaTrkList" style="flex:1;overflow-y:auto;border:1px solid var(--tagbg,#f0ebe3);border-radius:6px;padding:6px;min-height:120px;max-height:55vh;font-size:13px;">Chargement...</div>' +
            '</div>';
        if (typeof L !== 'undefined' && L.DomEvent) {
            L.DomEvent.disableClickPropagation(m);
            L.DomEvent.disableScrollPropagation(m);
        }
        function close() { m.remove(); }
        m.querySelector('#pwaTrkClose').onclick = close;
        m.onclick = function(e) { if (e.target === m) close(); };
        m.querySelector('#pwaTrkNew').onclick = function() {
            close();
            _trkStart();
        };
        var listEl = m.querySelector('#pwaTrkList');
        function refresh() {
            dbTrackAll().then(function(tracks) {
                tracks.sort(function(a, b) { return (b.startedAt || 0) - (a.startedAt || 0); });
                if (!tracks.length) {
                    listEl.innerHTML = '<div style="color:#999;font-style:italic;padding:10px;text-align:center;">Aucun parcours enregistre.</div>';
                    return;
                }
                listEl.innerHTML = tracks.map(function(t) {
                    var hl = (t.id === highlightId) ? 'background:#fdf6ec;' : '';
                    var st = t.status !== 'done' ? ' <span style="color:#e67e22;">(interrompu)</span>' : '';
                    if (t.shared) st += ' <span style="color:#16a085;">(partage)</span>';
                    return '<div data-id="' + t.id + '" style="border-bottom:1px solid var(--pan,#f4efe7);padding:8px 6px;' + hl + '">' +
                        '<div style="font-weight:600;color:var(--ink2,#5a3a1a);">' + escapeHtml(t.name) + st + '</div>' +
                        '<div style="color:#999;font-size:11px;margin:2px 0 6px;">' +
                        _trkFmtDist(t.distance || 0) + ' · ' + _trkFmtDur(t.activeMs || 0) +
                        ' · ' + (t.points ? t.points.length: 0) + ' pts' +
                        (t.gain ? ' · D+ ' + Math.round(t.gain) + ' m' : '') + '</div>' +
                        '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
                        '<button class="pwaTrkView" data-id="' + t.id + '" style="background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;border-radius:6px;padding:5px 9px;font:600 11px Segoe UI;cursor:pointer;">Voir sur la carte</button>' +
                        '<button class="pwaTrkRen" data-id="' + t.id + '" style="background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;border-radius:6px;padding:5px 9px;font:600 11px Segoe UI;cursor:pointer;">Renommer</button>' +
                        '<button class="pwaTrkGpx" data-id="' + t.id + '" style="background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;border-radius:6px;padding:5px 9px;font:600 11px Segoe UI;cursor:pointer;">Export GPX</button>' +
                        '<button class="pwaTrkShare" data-id="' + t.id + '" style="background:var(--prim,#8b4513);color:#fff;border:none;border-radius:6px;padding:5px 9px;font:600 11px Segoe UI;cursor:pointer;">Partager</button>' +
                        (t.status !== 'done' ? '<button class="pwaTrkResumeT" data-id="' + t.id + '" style="background:#27ae60;color:#fff;border:none;border-radius:6px;padding:5px 9px;font:600 11px Segoe UI;cursor:pointer;">Reprendre</button>' : '') +
                        '<button class="pwaTrkDel" data-id="' + t.id + '" style="background:#fff;color:#c0392b;border:1px solid #e8a8a0;border-radius:6px;padding:5px 9px;font:600 11px Segoe UI;cursor:pointer;">Supprimer</button>' +
                        '</div></div>';
                }).join('');
                listEl.querySelectorAll('.pwaTrkView').forEach(function(b) {
                    b.onclick = function() {
                        dbTrackGet(b.dataset.id).then(function(t) { close(); _trkViewOnMap(t); });
                    };
                });
                listEl.querySelectorAll('.pwaTrkGpx').forEach(function(b) {
                    b.onclick = function() { dbTrackGet(b.dataset.id).then(_trkExportGpx); };
                });
                listEl.querySelectorAll('.pwaTrkShare').forEach(function(b) {
                    b.onclick = function() {
                        dbTrackGet(b.dataset.id).then(function(t) {
                            if (t) _trkShare(t, refresh);
                        });
                    };
                });
                listEl.querySelectorAll('.pwaTrkRen').forEach(function(b) {
                    b.onclick = function() {
                        dbTrackGet(b.dataset.id).then(function(t) {
                            if (!t) return;
                            var nn = prompt('Nom du parcours:', t.name);
                            if (nn && nn.trim()) {
                                t.name = nn.trim();
                                dbTrackPut(t).then(refresh);
                            }
                        });
                    };
                });
                listEl.querySelectorAll('.pwaTrkDel').forEach(function(b) {
                    b.onclick = function() {
                        if (!confirm('Supprimer ce parcours definitivement ?')) return;
                        dbTrackDel(b.dataset.id).then(refresh);
                    };
                });
                listEl.querySelectorAll('.pwaTrkResumeT').forEach(function(b) {
                    b.onclick = function() {
                        dbTrackGet(b.dataset.id).then(function(t) {
                            if (!t) return;
                            close();
                            _trk = t; _trk.status = 'paused';
                            _trkLastTickTs = Date.now();
                            _trkShowWidget(); _trkStartTick();
                            _trkResume();
                        });
                    };
                });
            });
        }
        refresh();
    }

    // --- Reprise apres reload si un parcours etait en cours ---
    function _trkRecoverOnLoad() {
        dbTrackAll().then(function(tracks) {
            var live = tracks.filter(function(t) { return t.status !== 'done'; })
                .sort(function(a, b) { return (b.startedAt || 0) - (a.startedAt || 0); })[0];
            if (!live) return;
            setTimeout(function() {
                var go = confirm('Un parcours interrompu a ete trouve ('
                    + _trkFmtDist(live.distance || 0) + ', '
                    + (live.points ? live.points.length: 0) + ' points).\n\n'
                    + 'OK = reprendre l\'enregistrement\n'
                    + 'Annuler = le conserver tel quel (consultable dans Mes parcours)');
                if (go) {
                    _trk = live; _trk.status = 'paused';
                    _trkLastTickTs = Date.now();
                    _trkShowWidget(); _trkStartTick();
                    _trkResume();
                } else {
                    live.status = 'done';
                    dbTrackPut(live);
                }
            }, 2500);
        });
    }
    window.addEventListener('load', function() {
        setTimeout(_trkRecoverOnLoad, 1800);
    });

    function openTracksFeature() { _trkOpenManager(); }
    window._pwaTracks = openTracksFeature;

    // ===== Partage de ma position =====
    // Acquisition GPS ponctuelle (haute precision).
    function _getPositionOnce(onOk) {
        if (!navigator.geolocation) {
            showToast('Geolocalisation indisponible sur cet appareil.', 5000);
            return;
        }
        showToast('Acquisition de la position...', 3000);
        navigator.geolocation.getCurrentPosition(
            function(pos) { onOk(pos.coords); },
            function(err) {
                showToast(err && err.code === 1
                    ? 'Geolocalisation refusee. Autoriser l\'acces a la position.'
                    : 'Position introuvable. Se placer a ciel degage et reessayer.', 6000);
            },
            { enableHighAccuracy: true, timeout: 30000, maximumAge: 0 }
        );
    }
    // A — Publie un point "Position de ..." sur la carte collaborative.
    // Passe par le wrapper fetch -> hors-ligne: mis en file + marqueur orange.
    function _shareMyPositionOnMap() {
        var SU = window.SUPABASE_URL, SK = window.SUPABASE_KEY;
        if (!SU || !SK) {
            showToast('Partage indisponible (configuration Supabase absente).', 5000);
            return;
        }
        _getPositionOnce(function(c) {
            var auteur = (window.CONTRIBUTEUR || window.contributeurActuel || 'Position partagee');
            var d = new Date();
            var hh = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
            var body = {
                projet_id: (window.DRAWING_PROJET_ID || window.PROJET_ID || null),
                feature_type: 'point',
                geometry: { type: 'Point', coordinates: [c.longitude, c.latitude] },
                name: 'Position de ' + auteur + ' — ' + hh,
                description: 'Position partagee · precision ~' + Math.round(c.accuracy || 0)
                    + ' m · ' + d.toLocaleDateString('fr-FR') + ' ' + hh,
                category: 'Position',
                color: '#c0392b',
                auteur: auteur
            };
            try {
                if (typeof window._mapHash === 'function') body.created_on_carte_hash = window._mapHash();
            } catch(_e) {}
            showToast('Envoi de la position...', 3000);
            fetch(SU + '/rest/v1/custom_features', {
                method: 'POST',
                headers: {
                    'apikey': SK, 'Authorization': 'Bearer ' + SK,
                    'Content-Type': 'application/json', 'Prefer': 'return=minimal'
                },
                body: JSON.stringify(body)
            }).then(function(r) {
                if (r && (r.ok || r.status === 201 || r.status === 204)) {
                    showToast('Position publiee sur la carte.', 5000);
                    if (typeof window.loadCustomFeatures === 'function') {
                        setTimeout(function() { window.loadCustomFeatures(); }, 600);
                    }
                } else if (r && r.status === 202) {
                    showToast('Hors-ligne: position mise en file, publiee au retour reseau.', 6000);
                } else {
                    showToast('Echec de la publication (HTTP ' + (r ? r.status: '?') + ').', 6000);
                }
            }).catch(function(e) {
                showToast('Echec: ' + (e && e.message ? e.message: 'erreur reseau'), 6000);
            });
        });
    }
    // B — Partage externe via navigator.share (lien carte universel maps).
    function _shareMyPositionLink() {
        _getPositionOnce(function(c) {
            var lat = c.latitude.toFixed(6), lon = c.longitude.toFixed(6);
            var mapsUrl = 'https://www.google.com/maps?q=' + lat + ',' + lon;
            var carteUrl = location.href.split('#')[0].split('?')[0] + '#' + lat + ',' + lon;
            var txt = 'Ma position: ' + lat + ', ' + lon
                + ' (precision ~' + Math.round(c.accuracy || 0) + ' m)'
                + '\nCarte: ' + carteUrl;
            // navigator.share exige un geste utilisateur RECENT: impossible
            // de l'appeler directement apres le fix GPS asynchrone (activation
            // expiree -> rejet silencieux). On affiche un panneau ; le tap sur
            // "Partager" devient un geste valide.
            var ex = document.getElementById('pwaPosShareModal');
            if (ex) ex.remove();
            var m = document.createElement('div');
            m.id = 'pwaPosShareModal';
            m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:100070;' +
                'display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--sans,Segoe UI,sans-serif);';
            var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
            (fsEl && !fsEl.contains(document.body) ? fsEl: document.body).appendChild(m);
            m.innerHTML =
                '<div style="background:#fff;border-radius:12px;max-width:420px;width:100%;padding:20px 22px;">' +
                '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
                '<h2 style="margin:0;font-size:16px;color:var(--ink2,#5a3a1a);">Ma position</h2>' +
                '<button id="pwaPSClose" style="background:none;border:none;font-size:22px;cursor:pointer;color:var(--ink3,#8b7355);">&times;</button>' +
                '</div>' +
                '<div style="font-size:12px;color:var(--ink2,#5a3a1a);background:var(--pan,#faf7f2);border:1px solid var(--tagbg,#f0ebe3);border-radius:6px;padding:8px 10px;margin-bottom:12px;word-break:break-all;line-height:1.5;">'
                + lat + ', ' + lon + ' (~' + Math.round(c.accuracy || 0) + ' m)<br>'
                + '<a href="' + mapsUrl + '" target="_blank" rel="noopener" style="color:#1a73e8;">Ouvrir dans Maps</a></div>' +
                '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
                (navigator.share ? '<button id="pwaPSshare" style="flex:1;background:var(--prim,#8b4513);color:#fff;border:none;border-radius:8px;padding:10px;font:600 13px Segoe UI;cursor:pointer;">Partager</button>' : '') +
                '<button id="pwaPScopy" style="flex:1;background:var(--tagbg,#f0ebe3);color:var(--ink2,#5a3a1a);border:none;border-radius:8px;padding:10px;font:600 13px Segoe UI;cursor:pointer;">Copier</button>' +
                '</div></div>';
            function close() { m.remove(); }
            m.querySelector('#pwaPSClose').onclick = close;
            m.onclick = function(e) { if (e.target === m) close(); };
            var sh = m.querySelector('#pwaPSshare');
            if (sh) sh.onclick = function() {
                navigator.share({ title: 'Ma position', text: txt, url: mapsUrl })
                    .then(close)
                    .catch(function(err) {
                        if (err && err.name === 'AbortError') return;  // annule par l'utilisateur
                        showToast('Partage indisponible: utiliser Copier.', 5000);
                    });
            };
            m.querySelector('#pwaPScopy').onclick = function() {
                var full = txt + '\n' + mapsUrl;
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(full).then(function() {
                        showToast('Position copiee.', 4000); close();
                    }).catch(function() { prompt('Copier la position:', full); });
                } else {
                    prompt('Copier la position:', full);
                }
            };
        });
    }
    window._pwaSharePos = _shareMyPositionOnMap;

    // ============================================================
    //  C — Partage de position en DIRECT (polling, opt-in, TTL)
    //  Necessite la table Supabase live_positions (sql/live_positions.sql).
    //  Emission tant que l'app est au 1er plan ; sinon les autres voient
    //  la derniere position (limite web, comme l'enregistrement parcours).
    // ============================================================
    var _liveOn = false, _liveWatch = null, _liveLastSent = 0;
    var _livePoll = null, _liveLayer = null, _liveMarkers = {};
    var _liveTableMissing = false;
    var LIVE_TTL_MS = 180000;     // position consideree perimee apres 3 min
    var LIVE_SEND_MS = 15000;     // upsert au max toutes les 15 s
    var LIVE_POLL_MS = 15000;     // lecture des autres toutes les 15 s

    function _liveId() {
        var v;
        try { v = localStorage.getItem('pwaLiveId'); } catch(_e) {}
        if (!v) {
            v = 'lp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
            try { localStorage.setItem('pwaLiveId', v); } catch(_e) {}
        }
        return v;
    }
    function _liveName() {
        try { return localStorage.getItem('pwaLiveName') || ''; } catch(_e) { return ''; }
    }
    function _liveScope() {
        try { if (typeof window._mapHash === 'function') return String(window._mapHash()); } catch(_e) {}
        return (location.pathname.split('/').pop() || 'carte');
    }
    function _liveCreds() {
        return { u: window.SUPABASE_URL, k: window.SUPABASE_KEY };
    }

    function _liveUpsert(c) {
        var cr = _liveCreds();
        if (!cr.u || !cr.k || _liveTableMissing) return;
        var now = Date.now();
        var body = [{
            id: _liveId(),
            auteur: _liveName() || 'Anonyme',
            lat: +c.latitude.toFixed(6),
            lon: +c.longitude.toFixed(6),
            accuracy: Math.round(c.accuracy || 0),
            carte_hash: _liveScope(),
            updated_at: new Date(now).toISOString(),
            expires_at: new Date(now + LIVE_TTL_MS).toISOString()
        }];
        // _origFetch: ne PAS passer par la file offline (positions perimees
        // inutiles). on_conflict=id + merge-duplicates = upsert.
        _origFetch(cr.u + '/rest/v1/live_positions?on_conflict=id', {
            method: 'POST',
            headers: {
                'apikey': cr.k, 'Authorization': 'Bearer ' + cr.k,
                'Content-Type': 'application/json',
                'Prefer': 'resolution=merge-duplicates,return=minimal'
            },
            body: JSON.stringify(body)
        }).then(function(r) {
            if (r && (r.status === 404 || r.status === 400)) {
                r.text().then(function(t) {
                    if (/live_positions/.test(t) && /does not exist|relation/.test(t)) {
                        _liveTableMissing = true;
                        showToast('Partage live: table absente. Executer sql/live_positions.sql dans Supabase.', 8000);
                        _liveStop(true);
                    }
                }).catch(function(){});
            }
        }).catch(function(){});
    }

    function _liveStart() {
        if (_liveOn) return;
        if (!navigator.geolocation) { showToast('Geolocalisation indisponible.', 5000); return; }
        var nm = _liveName();
        if (!nm) {
            nm = (window.CONTRIBUTEUR || window.contributeurActuel || '').trim();
            nm = prompt('Nom affiche aux autres pour le partage en direct:', nm || '');
            if (nm == null) return;          // annule
            nm = (nm || 'Anonyme').trim().slice(0, 40);
            try { localStorage.setItem('pwaLiveName', nm); } catch(_e) {}
        }
        if (!confirm('Partager la position en direct avec les utilisateurs de cette carte ?\n\n'
            + '- Visible tant que l\'application reste ouverte (en arrière-plan ou écran verrouillé, la position se fige)\n'
            + '- Expire automatiquement après 3 min sans mise à jour\n'
            + '- Arrêt à tout moment par le bouton Position')) return;
        _liveOn = true;
        _liveLastSent = 0;
        _liveWatch = navigator.geolocation.watchPosition(function(pos) {
            if (!_liveOn) return;
            var now = Date.now();
            if (now - _liveLastSent < LIVE_SEND_MS) return;  // throttle
            _liveLastSent = now;
            _liveUpsert(pos.coords);
        }, function(){}, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
        _liveUpdateIndicator();
        showToast('Partage en direct active.', 4000);
    }
    function _liveStop(silent) {
        if (!_liveOn && !_liveWatch) { _liveUpdateIndicator(); return; }
        _liveOn = false;
        if (_liveWatch != null) {
            try { navigator.geolocation.clearWatch(_liveWatch); } catch(_e) {}
            _liveWatch = null;
        }
        var cr = _liveCreds();
        if (cr.u && cr.k && !_liveTableMissing) {
            try {
                _origFetch(cr.u + '/rest/v1/live_positions?id=eq.' + encodeURIComponent(_liveId()), {
                    method: 'DELETE',
                    headers: { 'apikey': cr.k, 'Authorization': 'Bearer ' + cr.k },
                    keepalive: true
                }).catch(function(){});
            } catch(_e) {}
        }
        _liveUpdateIndicator();
        if (!silent) showToast('Partage en direct arrete.', 4000);
    }
    // Best-effort: retirer ma ligne a la fermeture (sinon le TTL s'en charge)
    window.addEventListener('pagehide', function() { if (_liveOn) _liveStop(true); });

    function _liveEnsureLayer() {
        var map = findLeafletMap();
        if (!map || typeof L === 'undefined') return null;
        if (!_liveLayer) _liveLayer = L.layerGroup().addTo(map);
        return _liveLayer;
    }
    function _liveRender(rows) {
        var layer = _liveEnsureLayer();
        if (!layer) return;
        var mine = _liveId();
        var present = {};
        (rows || []).forEach(function(p) {
            if (!p || p.id === mine || p.lat == null || p.lon == null) return;
            present[p.id] = true;
            var ll = [p.lat, p.lon];
            var ageS = Math.max(0, Math.round((Date.now() - new Date(p.updated_at).getTime()) / 1000));
            var label = (p.auteur || 'Anonyme') + ' · il y a ' + ageS + ' s';
            var mk = _liveMarkers[p.id];
            if (!mk) {
                mk = L.marker(ll, {
                    icon: L.divIcon({
                        className: 'pwa-live-marker',
                        html: '<div style="width:18px;height:18px;border-radius:50%;background:#1a73e8;'
                            + 'border:3px solid #fff;box-shadow:0 0 0 2px #1a73e8,0 2px 6px rgba(0,0,0,0.4);"></div>',
                        iconSize: [18, 18], iconAnchor: [9, 9]
                    }), zIndexOffset: 8000
                }).addTo(layer);
                _liveMarkers[p.id] = mk;
            } else {
                mk.setLatLng(ll);
            }
            mk.bindTooltip(label, { direction: 'top', offset: [0, -10] });
        });
        Object.keys(_liveMarkers).forEach(function(id) {
            if (!present[id]) {
                try { layer.removeLayer(_liveMarkers[id]); } catch(_e) {}
                delete _liveMarkers[id];
            }
        });
    }
    function _livePollOnce() {
        var cr = _liveCreds();
        if (!cr.u || !cr.k || _liveTableMissing) return;
        var q = cr.u + '/rest/v1/live_positions?select=*'
            + '&carte_hash=eq.' + encodeURIComponent(_liveScope())
            + '&expires_at=gt.' + encodeURIComponent(new Date().toISOString());
        _origFetch(q, { headers: { 'apikey': cr.k, 'Authorization': 'Bearer ' + cr.k } })
            .then(function(r) {
                if (!r) return;
                if (r.status === 404 || r.status === 400) {
                    return r.text().then(function(t) {
                        if (/live_positions/.test(t) && /does not exist|relation/.test(t)) {
                            _liveTableMissing = true;
                            if (_livePoll) { clearInterval(_livePoll); _livePoll = null; }
                        }
                    });
                }
                if (r.ok) return r.json().then(_liveRender);
            }).catch(function(){});
    }
    function _liveStartPoll(attempt) {
        attempt = attempt || 0;
        if (_livePoll) return;
        if (!findLeafletMap() && attempt < 20) {
            setTimeout(function() { _liveStartPoll(attempt + 1); }, 700);
            return;
        }
        _livePollOnce();
        _livePoll = setInterval(_livePollOnce, LIVE_POLL_MS);
    }
    function _liveUpdateIndicator() {
        var pb = document.getElementById('pwaPosBtn');
        if (!pb) return;
        var lbl = document.getElementById('pwaPosLbl');
        var dot = document.getElementById('pwaPosDot');
        // Live actif: libelle "Position (live)" + bouton bleu (comme avant).
        if (lbl) lbl.textContent = _liveOn ? 'Position (live)' : 'Position';
        if (dot) { dot.style.display = 'none'; dot.style.animation = ''; }
        pb.style.setProperty('background',
            _liveOn ? 'rgba(26,115,232,0.95)' : 'rgba(255,255,255,0.95)', 'important');
        pb.style.setProperty('color', _liveOn ? '#fff' : '#5a3a1a', 'important');
    }
    function _liveToggle() {
        if (_liveOn) _liveStop(); else _liveStart();
    }
    window.addEventListener('load', function() {
        setTimeout(function() { _liveStartPoll(0); }, 1800);
    });

    // ===== GPS warm-up =====
    // Le premier appel a navigator.geolocation peut prendre 5-15s sur smartphone
    // car le module GPS doit s'allumer et acquerir un fix satellite. Si la
    // permission est deja accordee, on declenche un fix silencieux au load
    // pour qu'il soit deja disponible quand l'utilisateur clique sur le bouton
    // de geolocalisation. Resultat: reponse quasi-instantanee au 1er click.
    if (navigator.geolocation && navigator.permissions) {
        navigator.permissions.query({ name: 'geolocation' })
            .then(function(result) {
                if (result.state === 'granted') {
                    // Permission deja accordee: warm-up silencieux apres 3s
                    // (laisse la carte se charger d'abord pour ne pas competir
                    // sur les ressources)
                    setTimeout(function() {
                        navigator.geolocation.getCurrentPosition(
                            function() { console.log('[GPS] Warm-up reussi'); },
                            function(e) { console.log('[GPS] Warm-up echec:', e.message); },
                            { enableHighAccuracy: true, timeout: 30000, maximumAge: 0 }
                        );
                    }, 3000);
                }
            })
            .catch(function() {});
    }


    // ===== Indicateur d'acquisition GPS (bouton "localise") =====
    // Le LocateControl Folium a timeout=8000 : trop court pour un cold-start
    // GPS hors-ligne (30s-2min). On affiche un indicateur clair au clic, et si
    // le plugin echoue par timeout on relance un fix long nous-memes puis on
    // re-declenche le bouton (position alors chaude -> fix quasi-instantane).
    var _geoIndEl = null, _geoHardTimer = null, _geoRetryDone = false, _geoWatchId = null;

    function _geoShowIndicator(text) {
        if (!_geoIndEl) {
            _geoIndEl = document.createElement('div');
            _geoIndEl.id = 'pwaGeoIndicator';
            _geoIndEl.style.cssText =
                'position:fixed !important;top:14px !important;left:50% !important;' +
                'transform:translateX(-50%);z-index:100070 !important;' +
                'display:flex;align-items:center;gap:10px;padding:9px 16px;' +
                'background:rgba(40,40,40,0.95);color:#fff;border-radius:22px;' +
                'box-shadow:0 4px 14px rgba(0,0,0,0.28);font:600 12px var(--sans,Segoe UI,sans-serif);' +
                'max-width:90vw;';
            (document.body || document.documentElement).appendChild(_geoIndEl);
        }
        _geoIndEl.innerHTML =
            '<span style="width:14px;height:14px;border:2px solid rgba(255,255,255,0.35);' +
            'border-top-color:#27ae60;border-radius:50%;display:inline-block;' +
            'animation:pwaGeoSpin 0.8s linear infinite;flex:none;"></span>' +
            '<span style="flex:1;">' + text + '</span>' +
            '<button id="pwaGeoCancel" style="background:none;border:none;color:#bbb;' +
            'font-size:18px;cursor:pointer;padding:0 2px;line-height:1;flex:none;">&times;</button>';
        if (!document.getElementById('pwaGeoSpinStyle')) {
            var st = document.createElement('style');
            st.id = 'pwaGeoSpinStyle';
            st.textContent = '@keyframes pwaGeoSpin{to{transform:rotate(360deg)}}';
            document.head.appendChild(st);
        }
        document.getElementById('pwaGeoCancel').onclick = function() { _geoHideIndicator(); };
    }
    function _geoHideIndicator() {
        if (_geoHardTimer) { clearTimeout(_geoHardTimer); _geoHardTimer = null; }
        if (_geoWatchId != null && navigator.geolocation) {
            try { navigator.geolocation.clearWatch(_geoWatchId); } catch(_e) {}
            _geoWatchId = null;
        }
        if (_geoIndEl && _geoIndEl.parentNode) _geoIndEl.parentNode.removeChild(_geoIndEl);
        _geoIndEl = null;
    }
    function _geoFinalMessage(msg) {
        if (!_geoIndEl) _geoShowIndicator('');
        _geoIndEl.innerHTML =
            '<span style="flex:1;">' + msg + '</span>' +
            '<button id="pwaGeoCancel" style="background:none;border:none;color:#bbb;' +
            'font-size:18px;cursor:pointer;padding:0 2px;line-height:1;flex:none;">&times;</button>';
        document.getElementById('pwaGeoCancel').onclick = function() { _geoHideIndicator(); };
        setTimeout(function() {
            // Auto-hide seulement si c'est toujours ce message d'echec
            if (_geoIndEl && /introuvable|echec|refus/i.test(_geoIndEl.textContent)) _geoHideIndicator();
        }, 9000);
    }

    function _geoStartAcquisition() {
        _geoRetryDone = false;
        var offline = (typeof isAppOffline === 'function') ? isAppOffline() : !navigator.onLine;
        _geoShowIndicator(offline
            ? 'Acquisition GPS… (hors-ligne: peut prendre jusqu\'a 1-2 min, ciel degage)'
            : 'Acquisition GPS en cours…');
        if (_geoHardTimer) clearTimeout(_geoHardTimer);
        // Cap dur: si rien apres 2min30, on abandonne avec un message
        _geoHardTimer = setTimeout(function() {
            _geoFinalMessage('Position GPS introuvable. Va a ciel degage et reessaie.');
        }, 150000);
    }

    // Repli: le LocateControl a echoue (timeout 8s trop court). On tente un
    // fix long nous-memes puis on re-clique le bouton (position chaude).
    function _geoLongRetry(locateAnchor) {
        if (_geoRetryDone || !navigator.geolocation) return;
        _geoRetryDone = true;
        var offline = (typeof isAppOffline === 'function') ? isAppOffline() : !navigator.onLine;
        _geoShowIndicator(offline
            ? 'GPS lent (demarrage a froid hors-ligne)… recherche en cours, reste a ciel degage'
            : 'GPS lent… recherche en cours');
        navigator.geolocation.getCurrentPosition(
            function() {
                // Position desormais chaude (cachee par l'OS). Re-declencher le
                // bouton: le LocateControl la recupere via maximumAge -> instant.
                if (locateAnchor) {
                    try { locateAnchor.click(); } catch(_e) {}
                }
                // Filet: si le plugin ne reagit pas vite, on hide quand meme apres 6s
                setTimeout(function() {
                    if (_geoIndEl) _geoHideIndicator();
                }, 6000);
            },
            function(err) {
                _geoFinalMessage(err && err.code === 1
                    ? 'Geolocalisation refusee. Autorise-la dans les reglages.'
                    : 'Position GPS introuvable. Va a ciel degage et reessaie.');
            },
            { enableHighAccuracy: true, timeout: offline ? 120000 : 30000, maximumAge: 0 }
        );
    }

    function _hookLocateControl(attempt) {
        attempt = attempt || 0;
        var map = findLeafletMap();
        var ctl = document.querySelector('.leaflet-control-locate');
        if ((!map || !ctl) && attempt < 20) {
            setTimeout(function() { _hookLocateControl(attempt + 1); }, 600);
            return;
        }
        if (!map || !ctl) return;
        var anchor = ctl.querySelector('a') || ctl;

        // Clic utilisateur: si ca DEMARRE une acquisition (le plugin ajoute la
        // classe 'requesting'/'active' juste apres), afficher l'indicateur.
        anchor.addEventListener('click', function() {
            setTimeout(function() {
                var starting = ctl.classList.contains('requesting')
                    || ctl.classList.contains('active');
                if (starting) _geoStartAcquisition();
                else _geoHideIndicator();  // l'utilisateur a stoppe le suivi
            }, 60);
        });

        // Succes: le plugin a trouve la position
        map.on('locationfound', function() { _geoHideIndicator(); });

        // Echec: timeout 8s du plugin trop court -> repli fix long
        map.on('locationerror', function(e) {
            if (!_geoIndEl) return;  // pas d'acquisition en cours, ignorer
            if (!_geoRetryDone) {
                _geoLongRetry(anchor);
            } else {
                _geoFinalMessage(e && e.code === 1
                    ? 'Geolocalisation refusee. Autorise-la dans les reglages.'
                    : 'Position GPS introuvable. Va a ciel degage et reessaie.');
            }
        });
    }
    window.addEventListener('load', function() {
        setTimeout(function() { _hookLocateControl(0); }, 1200);
    });

    // ===== Badge derriere la fiche detail quand elle est ouverte =====
    // #modernDetailPanel (z-index 10002) : sur mobile = bottom-sheet, le badge
    // (z-index 100050) passait par-dessus. Quand la fiche est .open, on
    // descend le badge sous la fiche ; on le restaure a la fermeture.
    function _watchDetailPanelForBadge(attempt) {
        attempt = attempt || 0;
        var panel = document.getElementById('modernDetailPanel');
        if (!panel) {
            if (attempt < 15) setTimeout(function() { _watchDetailPanelForBadge(attempt + 1); }, 700);
            return;
        }
        function sync() {
            var badge = document.getElementById('pwaStatusBadge');
            var pb = document.getElementById('pwaPosBtn');
            var open = panel.classList.contains('open');
            var zi = open ? '9000' : '100050';
            if (badge) badge.style.setProperty('z-index', zi, 'important');
            if (pb) pb.style.setProperty('z-index', zi, 'important');
        }
        sync();
        new MutationObserver(sync).observe(panel, {
            attributes: true, attributeFilter: ['class']
        });
    }
    window.addEventListener('load', function() {
        setTimeout(function() { _watchDetailPanelForBadge(0); }, 1000);
    });

    // ===== Badge s'adapte au panneau (afficher/masquer) =====
    // Meme logique que le FAB geoloc (_setupGeolocFabPosition cote carte) :
    //  - mobile + sidebar ouverte (bottom-sheet) : remonter le badge au-dessus
    //  - desktop + sidebar ouverte (370px a gauche) : decaler le badge a droite
    //    de la sidebar (le badge est en bas-GAUCHE, donc masque sinon)
    //  - sinon: position par defaut (bas 10 / gauche 10)
    function _watchSidebarForBadge(attempt) {
        attempt = attempt || 0;
        var sidebar = document.getElementById('searchContainer');
        if (!sidebar) {
            if (attempt < 15) setTimeout(function() { _watchSidebarForBadge(attempt + 1); }, 700);
            return;
        }
        function adjust() {
            // Re-interroge le panneau a chaque passage : celui capture au
            // demarrage peut avoir ete remplace (chargement d'un projet).
            sidebar = document.getElementById('searchContainer') || sidebar;
            var badge = document.getElementById('pwaStatusBadge');
            if (!badge) return;
            var pb = document.getElementById('pwaPosBtn');
            var isMobile = window.innerWidth <= 768;
            var isOpen = !sidebar.classList.contains('collapsed');
            var bottom, left;
            if (isOpen && isMobile) {
                var h = sidebar.offsetHeight;
                var maxBottom = Math.floor(window.innerHeight * 0.55);
                bottom = Math.min(h + 8, maxBottom); left = 10;
            } else if (isOpen && !isMobile) {
                bottom = 10; left = sidebar.offsetWidth + 12;
            } else {
                bottom = 10; left = 10;
            }
            badge.style.setProperty('bottom', bottom + 'px', 'important');
            badge.style.setProperty('left', left + 'px', 'important');
            // Bouton Position: juste au-dessus du badge (~36 px plus haut)
            if (pb) {
                pb.style.setProperty('bottom', (bottom + 36) + 'px', 'important');
                pb.style.setProperty('left', left + 'px', 'important');
            }
        }
        window._pwaAdjustBadges = adjust;
        adjust();
        window.addEventListener('resize', adjust);
        new MutationObserver(adjust).observe(sidebar, {
            attributes: true, attributeFilter: ['class']
        });
        if (typeof ResizeObserver !== 'undefined') {
            new ResizeObserver(adjust).observe(sidebar);
        }
        setTimeout(adjust, 600);
        setTimeout(adjust, 1600);
    }
    window.addEventListener('load', function() {
        setTimeout(function() { _watchSidebarForBadge(0); }, 1000);
    });

    // ===== Bootstrap + auto-sync robuste =====
    // L'event 'online' ne tire que si la page est OUVERTE pendant la transition
    // offline -> online. Insuffisant car l'utilisateur ferme souvent l'app
    // entre la modif offline et le retour reseau. On ajoute donc:
    //   - replay au load si queue non vide
    //   - replay au focus (utilisateur revient sur l'onglet)
    //   - replay au visibilitychange (Android: passe en avant-plan)
    //   - polling toutes les 30s tant que queue non vide
    //   - register Background Sync (SW prend le relais meme app fermee)
    var _queuePollInterval = null;
    function ensureQueuePolling() {
        if (_queuePollInterval) return;
        _queuePollInterval = setInterval(function() {
            if (!navigator.onLine) return;
            dbAll().then(function(items) {
                if (items.length === 0) {
                    clearInterval(_queuePollInterval);
                    _queuePollInterval = null;
                } else {
                    replayQueue();
                }
            });
        }, 30000);
    }

    function autoReplay() {
        if (!navigator.onLine) return;
        dbAll().then(function(items) {
            if (items.length > 0) {
                replayQueue();
                ensureQueuePolling();
            }
        });
    }

    window.addEventListener('load', function() {
        setTimeout(function() {
            updateStatusBadge();
            // 0. Demander le stockage persistant (silencieux). Accorde sans
            //    prompt pour une PWA installee -> evite l'eviction des tuiles.
            _requestPersistentStorage(false);
            // 0. Mettre en cache la page courante (HTML) si en ligne, pour
            //    qu'elle soit lancable hors-ligne. Le 1er chargement n'est PAS
            //    intercepte par le SW -> sans ca: "Offline" au lancement.
            try {
                if (navigator.onLine && navigator.serviceWorker && navigator.serviceWorker.controller) {
                    navigator.serviceWorker.controller.postMessage({
                        type: 'CACHE_PAGE', url: location.href.split('#')[0]
                    });
                }
            } catch(_e) {}
            // 0. Patcher les TileLayers deja en place (maxNativeZoom etc.)
            _patchExistingTileLayers();
            // 0ter. maxNativeZoom adaptatif selon ce qui est reellement cache
            setTimeout(_applyAdaptiveNativeZoom, 400);
            // 0quater. re-armement par vue (net dans zones detaillees)
            setTimeout(function() { _setupNativeZoomReprobe(0); }, 700);
            // 0bis. Afficher la zone hors-ligne par defaut si une zone est storee
            //       (l'utilisateur peut la masquer via le menu si besoin)
            try {
                if (getStoredZone() && !_zoneHiddenByUser()) {
                    showPrecachedZoneOnMap(true);  // persistent=true: pas de fitBounds
                }
            } catch(_e) {}
            // 1. Restaurer les markers orange "en attente" depuis la queue IndexedDB
            //    (avant le replay: si on est online, le replay videra la queue et
            //    les markers seront remplaces par les vraies features ; si on est
            //    offline, ils resteront visibles jusqu'au retour reseau)
            restoreOfflineMarkersFromQueue();
            // 2. Tenter un sync si reseau dispo + queue non vide
            autoReplay();
            // Resync le flag mode test au SW (s'il a redemarre entre temps)
            if (isForcedOffline() && navigator.serviceWorker && navigator.serviceWorker.ready) {
                navigator.serviceWorker.ready.then(function(reg) {
                    if (reg.active) reg.active.postMessage({ type: 'SET_FORCE_OFFLINE', value: true });
                });
            }
        }, 800);
    });
    window.addEventListener('online', function() {
        updateStatusBadge();
        setTimeout(autoReplay, 500);
        _applyAdaptiveNativeZoom();  // en ligne: detail reseau complet
    });
    window.addEventListener('offline', function() {
        updateStatusBadge();
        _applyAdaptiveNativeZoom();  // hors-ligne: cap au zoom cache (upscale)
    });
    window.addEventListener('focus', autoReplay);
    document.addEventListener('visibilitychange', function() {
        if (document.visibilityState === 'visible') autoReplay();
    });

    // Ecouter les messages du SW (Background Sync notifie quand sync est faite)
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', function(e) {
            var d = e.data || {};
            if (d.type === 'QUEUE_SYNCED') {
                console.log('[PWA Sync] BG terminee: ' + d.processed + ' traitee(s), ' +
                            d.dropped + ' droppee(s), ' + d.remaining + ' restante(s)');
                updateQueueBadge();
                if (d.processed > 0) {
                    showToast(d.processed + ' modification(s) synchronisee(s)' +
                              (d.dropped > 0 ? ' (' + d.dropped + ' rejetee(s))' : ''));
                    // Nettoyer les markers offline + recharger les vraies features
                    clearOfflineLayer();
                    if (typeof window.loadCustomFeatures === 'function') {
                        setTimeout(function() { window.loadCustomFeatures(); }, 300);
                    }
                }
            }
        });
    }

    // Expose API
    window._pwa = window._pwa || {};
    window._pwa.replayQueue = replayQueue;
    window._pwa.getQueue = dbAll;
    window._pwa.clearCache = clearCache;
    window._pwa.stats = getCacheStats;
    window._pwa.openMenu = openOfflineMenu;
    window._pwa.openQueue = openQueueDetailsModal;
    window._pwa.rename = openRenameShortcutModal;
    window._pwa.install = openInstallFlow;
    window._pwa.toast = showToast;

    // ===== Surcharge gestionnaire de rasters (fix blend + mobile) =====
    // Remplace openDynRasterManager (defini dans la carte) : (1) blend applique
    // ET memorise meme pour imageOverlay (getElement, pas seulement getContainer),
    // (2) layout bottom-sheet sur mobile -> la carte reste visible pendant le reglage.
    function _fixedRasterManager(leafletMap) {
        if (!leafletMap) leafletMap = (typeof findLeafletMap === 'function') ? findLeafletMap() : null;
        if (!leafletMap) return;
        var ex = document.getElementById('rasterMgrModal');
        if (ex) { ex.remove(); if (typeof _fabBehindPanel === 'function') _fabBehindPanel(); return; }
        var layers = window._rasterLayers || [];
        var isMobile = window.innerWidth < 760;
        var modal = document.createElement('div');
        modal.id = 'rasterMgrModal';
        if (isMobile) {
            modal.style.cssText = 'position:fixed;left:0;right:0;bottom:0;max-height:40vh;'
                + 'background:rgba(255,255,255,0.96);border-top-left-radius:14px;border-top-right-radius:14px;'
                + 'box-shadow:0 -3px 18px rgba(0,0,0,0.25);z-index:10100;font-family:var(--sans,Segoe UI,sans-serif);'
                + 'font-size:13px;display:flex;flex-direction:column;overflow:hidden;';
        } else {
            var top = 100, right = 10, mb = document.getElementById('rasterMgrBtn');
            if (mb) { var br = mb.getBoundingClientRect(); top = br.bottom + 6; right = window.innerWidth - br.right; }
            modal.style.cssText = 'position:fixed;top:' + top + 'px;right:' + right + 'px;width:300px;max-height:80vh;'
                + 'background:white;border-radius:10px;box-shadow:0 4px 20px rgba(0,0,0,0.15);z-index:10100;'
                + 'font-family:var(--sans,Segoe UI,sans-serif);font-size:13px;overflow:hidden;display:flex;flex-direction:column;';
        }
        var header = document.createElement('div');
        header.style.cssText = 'padding:10px 16px;font-size:10px;color:var(--ink3,#8b7355);text-transform:uppercase;'
            + 'letter-spacing:0.6px;font-weight:700;display:flex;justify-content:space-between;align-items:center;'
            + 'border-bottom:1px solid var(--tagbg,#f0ebe3);background:var(--pan,#faf7f2);';
        header.innerHTML = '<span>Rasters (' + layers.length + ')</span>'
            + '<span id="rasterMgrClose" style="cursor:pointer;font-size:20px;color:var(--ink3,#8b7355);padding:0 8px;line-height:1">&times;</span>';
        var body = document.createElement('div');
        body.style.cssText = 'padding:10px;overflow-y:auto;flex:1;';
        modal.appendChild(header); modal.appendChild(body);
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.body;
        fsEl.appendChild(modal);
        if (typeof _fabBehindPanel === 'function') _fabBehindPanel();  // cache la loupe / passe les FAB derriere

        function applyBlend(layer, mode) {
            var el = (layer.getElement && layer.getElement()) || (layer.getContainer && layer.getContainer()) || null;
            if (el) el.style.mixBlendMode = (mode === 'normal' ? '' : mode);
            layer._rasterMeta = layer._rasterMeta || {};
            layer._rasterMeta.blend_mode = mode;
        }
        // Ordre d'empilement = ordre de window._rasterLayers: 1er de la liste = AU-DESSUS.
        function assignZ() {
            var arr = window._rasterLayers || [];
            var n = arr.length;
            arr.forEach(function(layer, i) {
                if (layer.setZIndex) { try { layer.setZIndex(300 + (n - 1 - i)); } catch (_e) {} }
            });
        }
        function render() {
            body.innerHTML = '';
            assignZ();
            var arr = window._rasterLayers || [];
            // Regroupement par categorie (group_name) en conservant l'ordre global
            // (= ordre d'empilement z-index). Chaque categorie est un parent pliable
            // dont la case a cocher affiche/masque d'un coup tous ses enfants (etat
            // indetermine si seulement certains sont visibles).
            var grouped = {}, order = [];
            arr.forEach(function(layer) {
                var g = (layer._rasterMeta && layer._rasterMeta.group) || 'Rasters';
                if (!grouped[g]) { grouped[g] = []; order.push(g); }
                grouped[g].push(layer);
            });
            order.forEach(function(g) {
                var groupLayers = grouped[g];
                var head = document.createElement('div');
                head.style.cssText = 'display:flex;align-items:center;gap:7px;margin:4px 2px 6px;'
                    + 'border-bottom:1px solid var(--bd2,#e5ddd0);padding-bottom:4px;';
                var caret = document.createElement('span');
                caret.textContent = '▾';
                caret.style.cssText = 'cursor:pointer;color:var(--ink3,#8b7355);font-size:11px;width:11px;text-align:center;user-select:none;';
                var pcb = document.createElement('input');
                pcb.type = 'checkbox';
                pcb.style.cssText = 'cursor:pointer;margin:0';
                var lab = document.createElement('span');
                lab.textContent = g + ' (' + groupLayers.length + ')';
                lab.style.cssText = 'font-size:10px;color:var(--ink3,#8b7355);text-transform:uppercase;letter-spacing:0.5px;'
                    + 'font-weight:700;cursor:pointer;flex:1';
                head.appendChild(caret); head.appendChild(pcb); head.appendChild(lab);
                body.appendChild(head);
                var wrap = document.createElement('div');
                body.appendChild(wrap);
                groupLayers.forEach(function(layer) { card(layer, arr.indexOf(layer), arr.length, wrap); });

                function refreshParent() {
                    var vis = 0;
                    groupLayers.forEach(function(l) { if (leafletMap.hasLayer(l)) vis++; });
                    pcb.checked = vis > 0;
                    pcb.indeterminate = vis > 0 && vis < groupLayers.length;
                }
                refreshParent();
                // La case parent relaie son etat aux cases enfants (qui portent
                // l'ajout/retrait de couche + le style + le z-index).
                pcb.onchange = function() {
                    var want = pcb.checked;
                    pcb.indeterminate = false;
                    var cbs = wrap.querySelectorAll('.dynRVis');
                    for (var i = 0; i < cbs.length; i++) {
                        if (cbs[i].checked !== want) { cbs[i].checked = want; cbs[i].dispatchEvent(new Event('change')); }
                    }
                    refreshParent();
                };
                wrap.addEventListener('change', function(e) {
                    if (e.target && e.target.classList && e.target.classList.contains('dynRVis')) refreshParent();
                });
                function toggleCollapse() {
                    var hidden = wrap.style.display === 'none';
                    wrap.style.display = hidden ? '' : 'none';
                    caret.textContent = hidden ? '▾' : '▸';
                }
                caret.onclick = toggleCollapse;
                lab.onclick = toggleCollapse;
            });
        }
        function card(layer, idx, n, container) {
            var m = layer._rasterMeta || {};
            var visible = leafletMap.hasLayer(layer);
            var op = layer.options.opacity != null ? layer.options.opacity: 0.85;
            var blend = m.blend_mode || 'normal';
            var row = document.createElement('div');
            row.style.cssText = 'background:var(--pan,#faf7f2);border:1px solid ' + (visible ? '#8b4513' : '#f0ebe3')
                + ';border-radius:6px;padding:9px 10px;margin-bottom:7px;';
            row.innerHTML =
                '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">'
                + '<div style="font-weight:600;color:var(--ink2,#5a3a1a);font-size:12px">' + (m.name || m.safe_name || 'raster') + '</div>'
                + '<span style="display:flex;align-items:center;gap:5px">'
                + '<button class="dynRUp" title="Monter (au-dessus)"' + (idx === 0 ? ' disabled' : '') + ' style="border:1px solid #c0a080;background:' + (idx === 0 ? '#eee' : '#fff') + ';border-radius:4px;cursor:' + (idx === 0 ? 'default' : 'pointer') + ';padding:1px 7px;color:var(--ink2,#5a3a1a)">&#9650;</button>'
                + '<button class="dynRDown" title="Descendre (en-dessous)"' + (idx === n - 1 ? ' disabled' : '') + ' style="border:1px solid #c0a080;background:' + (idx === n - 1 ? '#eee' : '#fff') + ';border-radius:4px;cursor:' + (idx === n - 1 ? 'default' : 'pointer') + ';padding:1px 7px;color:var(--ink2,#5a3a1a)">&#9660;</button>'
                + '<label style="cursor:pointer;font-size:11px;color:var(--ink3,#8b7355)"><input type="checkbox" class="dynRVis"' + (visible ? ' checked' : '') + '> Vis.</label>'
                + '</span>'
                + '</div>'
                + '<div style="display:flex;gap:8px;align-items:center;font-size:11px;color:#666">'
                + '<span style="white-space:nowrap">Opac.</span>'
                + '<input type="range" class="dynROpa" min="0" max="1" step="0.05" value="' + op + '" style="flex:1;min-width:60px">'
                + '<select class="dynRBlend" style="padding:3px;border:1px solid #d0c0b0;border-radius:4px;font-size:11px">'
                + ['normal', 'multiply', 'darken', 'screen', 'overlay', 'lighten'].map(function(b) {
                    return '<option value="' + b + '"' + (b === blend ? ' selected' : '') + '>' + b + '</option>';
                }).join('') + '</select>'
                + '<button class="dynRCenter" title="Centrer" style="border:1px solid #c0a080;background:#fff;border-radius:4px;cursor:pointer;padding:3px 7px;color:var(--ink2,#5a3a1a)">&#9678;</button>'
                + '</div>';
            (container || body).appendChild(row);
            row.querySelector('.dynRVis').onchange = function(e) {
                if (e.target.checked) { leafletMap.addLayer(layer); applyBlend(layer, layer._rasterMeta && layer._rasterMeta.blend_mode || 'normal'); assignZ(); }
                else leafletMap.removeLayer(layer);
                row.style.borderColor = e.target.checked ? '#8b4513' : '#f0ebe3';
            };
            row.querySelector('.dynROpa').oninput = function(e) { layer.setOpacity(parseFloat(e.target.value)); };
            row.querySelector('.dynRBlend').onchange = function(e) { applyBlend(layer, e.target.value); };
            row.querySelector('.dynRCenter').onclick = function() {
                try { if (layer.getBounds) leafletMap.fitBounds(layer.getBounds(), { maxZoom: 19 }); } catch (_e) {}
            };
            row.querySelector('.dynRUp').onclick = function() {
                var arr = window._rasterLayers, i = arr.indexOf(layer);
                if (i > 0) { arr.splice(i, 1); arr.splice(i - 1, 0, layer); render(); }
            };
            row.querySelector('.dynRDown').onclick = function() {
                var arr = window._rasterLayers, i = arr.indexOf(layer);
                if (i >= 0 && i < arr.length - 1) { arr.splice(i, 1); arr.splice(i + 1, 0, layer); render(); }
            };
        }
        render();
        document.getElementById('rasterMgrClose').onclick = function() { modal.remove(); if (typeof _fabBehindPanel === 'function') _fabBehindPanel(); };
    }
    function _fixRasterManager() {
        window.openDynRasterManager = _fixedRasterManager;
        var b = document.getElementById('rasterMgrBtn');
        if (b) b.onclick = function() { _fixedRasterManager(); };
    }
    setTimeout(_fixRasterManager, 1500);
    setTimeout(_fixRasterManager, 3500);

    // ===== FAB derriere le panneau de recherche quand il est ouvert =====
    // #pwaPosBtn / #pwaStatusBadge ont un z-index (100050) > celui du panneau
    // #searchContainer (10000) -> ils flottent PAR-DESSUS le panneau ouvert. On
    // les passe derriere quand le panneau est ouvert. Et on empeche le FAB geoloc
    // (.leaflet-bottom.leaflet-right) d'etre pousse au MILIEU quand le panneau est
    // agrandi (sa hauteur poussait le FAB a ~55% de l'ecran).
    var _fabModalIds = ['rasterMgrModal', 'editCustomModal', 'detailCustomModal',
                        'editModal', 'citationModal'];
    function _fabVisible(el) {
        if (!el) return false;
        // position:fixed -> offsetParent vaut null meme visible : on lit le style.
        var s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
    }
    function _modaleOverlay() {
        // Vraies fenetres modales uniquement : la fiche et le panneau de
        // recherche ne doivent pas faire disparaitre les controles de carte.
        for (var i = 0; i < _fabModalIds.length; i++) {
            if (_fabVisible(document.getElementById(_fabModalIds[i]))) return true;
        }
        return false;
    }
    function _anyModalOpen() {
        // Fiche toponyme : toujours presente dans le DOM, glissee hors ecran
        // quand elle est fermee -> on se fie a la classe posee sur le body.
        if (document.body && document.body.classList.contains('detail-open')) return true;
        var dp = document.getElementById('modernDetailPanel');
        if (dp && dp.classList.contains('open')) return true;
        for (var i = 0; i < _fabModalIds.length; i++) {
            if (_fabVisible(document.getElementById(_fabModalIds[i]))) return true;
        }
        return false;
    }
    function _watchFabModals() {
        _fabModalIds.forEach(function(id) {
            var m = document.getElementById(id);
            if (m && !m._fabWatched) {
                m._fabWatched = true;
                try {
                    new MutationObserver(function() { _fabSchedule(); })
                        .observe(m, { attributes: true, attributeFilter: ['class', 'style'] });
                } catch (e) {}
            }
        });
    }
    var _sbWatched = null;
    function _watchSidebarLive() {
        var sb = document.getElementById('searchContainer');
        if (!sb || sb === _sbWatched) return;
        _sbWatched = sb;
        try {
            new MutationObserver(function() { _fabSchedule(); })
                .observe(sb, { attributes: true, attributeFilter: ['class', 'style'] });
        } catch (e) {}
        try {
            if (typeof ResizeObserver !== 'undefined') {
                new ResizeObserver(function() { _fabSchedule(); }).observe(sb);
            }
        } catch (e) {}
        _fabSchedule();
    }
    var _bodyWatched = false;
    function _watchBodyClasses() {
        if (_bodyWatched || !document.body) return;
        _bodyWatched = true;
        try {
            // `detail-open` sur le body et `.open` sur la fiche deplacent le
            // controle des calques : il faut repositionner ce qui s'y accroche.
            // rappel differe : le controle des calques a une transition de 0,3 s,
            // sa position finale n'est connue qu'apres.
            var _reposer = function() {
                _fabSchedule();
                setTimeout(_fabBehindPanel, 360);
            };
            new MutationObserver(_reposer)
                .observe(document.body, { attributes: true, attributeFilter: ['class'] });
            var dp = document.getElementById('modernDetailPanel');
            if (dp) {
                new MutationObserver(_reposer)
                    .observe(dp, { attributes: true, attributeFilter: ['class', 'style'] });
            }
        } catch (e) {}
    }
    /* Un seul passage par image : _fabBehindPanel lit le style calcule
       (getComputedStyle), ce qui force un recalcul de toute la page. */
    var _fabRafPending = false;
    function _fabSchedule() {
        if (_fabRafPending) return;
        _fabRafPending = true;
        requestAnimationFrame(function() { _fabRafPending = false; _fabBehindPanel(); });
    }
    /* Mutations sous .leaflet-container (tuiles, marqueurs, dizaines par
       seconde pendant un deplacement ou un zoom) : sans effet sur les FAB ni
       sur les fenetres, on les ignore (mesure du 2026-10-09 : _fabVisible
       etait la fonction la plus couteuse pendant les gestes). */
    function _fabHorsCarte(recs) {
        for (var i = 0; i < recs.length; i++) {
            var t = recs[i].target;
            if (!(t && t.closest && t.closest('.leaflet-container'))) return true;
            /* fenetre raster ouverte en plein ecran : inseree dans l'element
               plein ecran, qui peut etre la carte elle-meme */
            var ns = [recs[i].addedNodes, recs[i].removedNodes];
            for (var a = 0; a < 2; a++) {
                for (var j = 0; j < ns[a].length; j++) {
                    if (ns[a][j].id && _fabModalIds.indexOf(ns[a][j].id) >= 0) return true;
                }
            }
        }
        return false;
    }
    function _fabBehindPanel() {
        _watchSidebarLive();
        _watchBodyClasses();
        var sb = document.getElementById('searchContainer');
        // Derriere si le panneau de recherche OU la fenetre raster est ouverte.
        var open = (sb && !sb.classList.contains('collapsed')) || _anyModalOpen();
        ['pwaPosBtn', 'pwaStatusBadge'].forEach(function(id) {
            var el = document.getElementById(id);
            if (el) el.style.setProperty('z-index', open ? '9990' : '100050', 'important');
        });
        // Controles de carte (calques, raster) : z-index 10001, donc au-dessus
        // des fenetres modales (10000). Ils recouvraient la fenetre resume et sa
        // croix de fermeture. On les efface le temps de la modale.
        var _mo = _modaleOverlay();
        // floatingButtons (loupe de recherche) partage le z-index 100000 des
        // modales : il passait devant la fenetre resume et couvrait ses
        // boutons. Il s'efface avec les autres controles de carte.
        ['modernLayerControl', 'rasterMgrBtn', 'floatingButtons'].forEach(function(id) {
            var el = document.getElementById(id);
            if (!el) return;
            if (_mo) {
                el.style.setProperty('opacity', '0', 'important');
                el.style.setProperty('pointer-events', 'none', 'important');
            } else {
                el.style.removeProperty('opacity');
                el.style.removeProperty('pointer-events');
            }
        });
        // FAB geoloc : position recalculee depuis l'etat VIVANT du panneau.
        // (avant : seulement remis a zero si le panneau depassait 50% de l'ecran,
        // d'ou un FAB bloque en plein milieu apres reconstruction du panneau)
        var geo = document.querySelector('.leaflet-bottom.leaflet-right');
        if (geo) {
            var sbVisible = !!sb && !sb.classList.contains('collapsed')
                && window.getComputedStyle(sb).display !== 'none' && sb.offsetWidth > 0;
            if (sbVisible && window.innerWidth <= 768) {
                var maxB = Math.floor(window.innerHeight * 0.55);
                geo.style.bottom = Math.min(sb.offsetHeight + 8, maxB) + 'px';
            } else {
                geo.style.bottom = '';
            }
        }
        // Badges Position / En ligne : meme recalcul (leur observateur est lui
        // aussi attache au panneau capture au demarrage).
        if (typeof window._pwaAdjustBadges === 'function') { try { window._pwaAdjustBadges(); } catch (e) {} }
        // Bouton recherche (#panelToggle) : cache quand la FENETRE RASTER est
        // ouverte, reaffiche quand elle est fermee. !important INLINE car la carte
        // tourne en pseudo-plein-ecran ou ".leaflet-pseudo-fullscreen #panelToggle"
        // force display:flex !important -> seul un !important inline le bat.
        var pt = document.getElementById('panelToggle');
        if (pt) {
            if (document.getElementById('rasterMgrModal')) pt.style.setProperty('display', 'none', 'important');
            else pt.style.removeProperty('display');
        }
    }
    (function _initFabBehind() {
        var sb = document.getElementById('searchContainer');
        if (!sb) { setTimeout(_initFabBehind, 600); return; }
        try { new MutationObserver(function() { _fabSchedule(); }).observe(sb, { attributes: true, attributeFilter: ['class', 'style'] }); } catch (_e) {}
        try { if (typeof ResizeObserver !== 'undefined') new ResizeObserver(function() { _fabSchedule(); }).observe(sb); } catch (_e2) {}
        // Detecte aussi l'ouverture/fermeture de la fenetre raster (ajout/retrait au DOM).
        try { new MutationObserver(function(recs) { if (!_fabHorsCarte(recs)) return; _watchFabModals(); _watchSidebarLive(); _fabSchedule(); }).observe(document.body, { childList: true, subtree: true }); } catch (_e3) {}
        window.addEventListener('resize', function() { _fabSchedule(); });
        _watchFabModals();
        _fabBehindPanel();
        setTimeout(function() { _watchFabModals(); _fabBehindPanel(); }, 1200);
        setTimeout(_fabBehindPanel, 3000);
    })();

    // ===== Rasters attaches a un PROJET (overlay) =====
    // DECOUPLE de la liste de projets de la carte: on charge TOUS les rasters
    // de projet (lecture publique RLS) et on affiche ceux dont l'emprise recoupe
    // la carte. Un overlay apparait donc sur TOUTE carte couvrant sa zone, meme
    // si elle ne liste pas son projet dans PROJETS_DISPONIBLES (l'ancien filtre
    // par projet faisait disparaitre les overlays sur les cartes voisines). Les
    // overlays hors de la vue initiale apparaissent des qu'on se deplace dessus.
    function _projetRasterInView(map, rw) {
        // Tuiles XYZ (raster_folder sans emprise) : toujours candidat (Leaflet
        // ne charge que les tuiles dans la vue -> cout nul hors zone).
        if (rw.raster_folder && !rw.bounds_json) return true;
        if (!rw.bounds_json) return false;
        try { return map.getBounds().intersects(L.latLngBounds(rw.bounds_json)); }
        catch (e) { return false; }
    }
    function _applyProjetRasters(map, rows) {
        window._dynamicRasters = window._dynamicRasters || [];
        window._projetRasterKeys = window._projetRasterKeys || {};
        var added = 0;
        rows.forEach(function(rw) {
            // Rasters du projet actif seulement (et non plus de toute la
            // liste blanche figee de la carte).
            if (String(rw.projet_id) !== String(window.PROJET_ID)) return;
            var key = 'pr_' + rw.projet_id + '_' + (rw.nom_affiche || rw.image_url || rw.raster_folder);
            if (window._projetRasterKeys[key]) return;
            if (rw.actif === false) return;              // desactive depuis l'admin
            if (!_projetRasterInView(map, rw)) return;   // pas (encore) dans la zone
            var op = (rw.opacity != null) ? Number(rw.opacity) : 0.85;
            var blend = rw.blend_mode || 'normal';
            var lyr = null;
            if (rw.image_url && rw.bounds_json) {
                lyr = L.imageOverlay(rw.image_url, rw.bounds_json, {
                    opacity: op, interactive: false, zIndex: 300,
                    className: 'dyn-raster dyn-raster-blend-' + blend
                });
            } else if (rw.raster_folder) {
                lyr = L.tileLayer(
                    'https://clairecasanova-rgb.github.io/raster-tiles-corse/'
                    + rw.raster_folder + '/{z}/{x}/{y}.png',
                    { opacity: op, minNativeZoom: rw.min_zoom || 14,
                      maxNativeZoom: rw.max_zoom || 18, maxZoom: 22, zIndex: 300,
                      className: 'dyn-raster dyn-raster-blend-' + blend });
            }
            if (!lyr) return;
            window._projetRasterKeys[key] = true;
            lyr._pwaProjetKey = key;
            lyr._pwaProjetId = rw.projet_id;
            var slug = rw.raster_folder
                || (rw.image_url ? rw.image_url.split('/').pop().replace(/\.[a-z]+$/i, '') : ('projet' + rw.projet_id));
            if (blend !== 'normal') {
                lyr.on('add', function() {
                    try {
                        var c = lyr.getElement ? lyr.getElement() : (lyr.getContainer ? lyr.getContainer() : null);
                        if (c) c.style.mixBlendMode = blend;
                    } catch (_eb) {}
                });
            }
            if (rw.visible_default !== false) lyr.addTo(map);
            // Description de la couche pour le gestionnaire : sans elle, les
            // rasters entres dans la vue lors d'un 2e deplacement tombaient
            // dans un groupe "Rasters" sous le nom "raster" (2026-10-09).
            lyr._rasterMeta = {
                name: rw.nom_affiche || slug, safe_name: slug,
                blend_mode: blend, opacity: op,
                visible_default: rw.visible_default !== false,
                group: rw.group_name || 'Rasters de projet'
            };
            // Meme registre que les rasters de carte -> la fenetre de gestion
            // des rasters (toggle / opacite / blend) les prend en charge.
            window._dynamicRasters.push({ layer: lyr, meta: {
                raster_folder: slug, nom_affiche: rw.nom_affiche || slug,
                blend_mode: blend, opacity: op,
                visible_default: rw.visible_default !== false,
                group_name: rw.group_name || 'Rasters de projet'
            } });
            added++;
        });
        if (added && typeof window.createDynRasterManagerBtn === 'function') {
            try { window.createDynRasterManagerBtn(map); } catch (_em) {}
            // bouton masque par un projet precedent sans raster : le remontrer
            var _b = document.getElementById('rasterMgrBtn');
            if (_b) { _b.style.display = ''; _b.title = 'Gerer les rasters (' + (window._rasterLayers || []).length + ')'; }
        }
        return added;
    }
    function _loadProjetRasters() {
        var SU = window.SUPABASE_URL, SK = window.SUPABASE_KEY;
        if (!SU || !SK || typeof L === 'undefined') return;
        var map = (typeof findLeafletMap === 'function') ? findLeafletMap() : null;
        if (!map) { setTimeout(_loadProjetRasters, 1500); return; }
        // Lecture publique de la table (RLS SELECT autorise a anon). On garde
        // toutes les lignes : _applyProjetRasters ne pose que celles du projet
        // ACTIF (decision du 2026-10-09), et un changement de projet remet la
        // liste a jour. L'emprise (in-view) filtre ensuite.
        fetch(SU + '/rest/v1/projet_rasters?select=*&order=ordre', {
            headers: { 'apikey': SK, 'Authorization': 'Bearer ' + SK }
        }).then(function(r) { return r.ok ? r.json() : []; }).then(function(rows) {
            if (!rows || !rows.length) return;
            window._projetRasterRows = rows;
            _applyProjetRasters(map, rows);
            // Re-evalue a chaque deplacement: un overlay hors vue initiale
            // s'ajoute des qu'on navigue sur sa zone (dedoublonne via les cles).
            if (!map._projetRastersHooked) {
                map._projetRastersHooked = true;
                map.on('moveend', function() {
                    _applyProjetRasters(map, window._projetRasterRows || []);
                });
            }
        }).catch(function(_e3) {});
    }
    /* Changement de projet : retirer les rasters de projet qui ne sont pas
       ceux du nouveau projet (carte + registres du gestionnaire), puis poser
       ceux du projet actif. Les rasters de CARTE (carte_rasters, rasters
       embarques) ne sont pas touches : ils n'ont pas _pwaProjetId. */
    function _resetProjetRasters() {
        var map = (typeof findLeafletMap === 'function') ? findLeafletMap() : null;
        if (!map) return;
        var garder = function(l) { return !l || l._pwaProjetId == null || String(l._pwaProjetId) === String(window.PROJET_ID); };
        var retires = 0;
        (window._dynamicRasters || []).slice().forEach(function(it) {
            var l = it && it.layer;
            if (garder(l)) return;
            try { if (map.hasLayer(l)) map.removeLayer(l); } catch (_er) {}
            if (window._projetRasterKeys) delete window._projetRasterKeys[l._pwaProjetKey];
            retires++;
        });
        window._dynamicRasters = (window._dynamicRasters || []).filter(function(it) { return garder(it && it.layer); });
        if (window._rasterLayers) window._rasterLayers = window._rasterLayers.filter(garder);
        if (retires) {
            var m = document.getElementById('rasterMgrModal');
            if (m) m.remove();   // fenetre ouverte : sa liste n'est plus juste
        }
        var ajoutes = _applyProjetRasters(map, window._projetRasterRows || []);
        var btn = document.getElementById('rasterMgrBtn');
        if (btn) {
            var n = (window._rasterLayers || []).length;
            btn.title = 'Gerer les rasters (' + n + ')';
            btn.style.display = n ? '' : 'none';
        } else if (ajoutes && typeof window.createDynRasterManagerBtn === 'function') {
            try { window.createDynRasterManagerBtn(map); } catch (_em) {}
        }
    }
    (function _suivreChangeProjet() {
        var o = window.changeProjet;
        if (typeof o !== 'function') { setTimeout(_suivreChangeProjet, 800); return; }
        if (o._pwaRasters) return;
        var w = function() {
            var r = o.apply(this, arguments);
            Promise.resolve(r).then(function() { setTimeout(_resetProjetRasters, 300); }, function() {});
            return r;
        };
        w._pwaRasters = true;
        window.changeProjet = w;
    })();
    setTimeout(_loadProjetRasters, 2000);
})();

/* =====================================================================
   PATCH RUNTIME (2026-07) : bouton "Appareil photo" a l'ajout / edition
   de point. Les cartes deja deployees n'ont qu'un input "galerie"
   (accept=image/*, SANS capture) -> sur mobile le navigateur ouvre la
   galerie et n'offre pas l'appareil photo. On injecte, a cote de chaque
   input photo, un bouton qui declenche un input dedie capture="environment"
   (ouvre l'appareil photo arriere), et on route le fichier vers l'input
   d'origine pour reutiliser l'apercu + la compression + l'upload existants.
   S'applique a TOUTES les cartes sans regeneration (pwa-ui.js network-first).
   ===================================================================== */
(function pwaCameraButtonPatch() {
    'use strict';

    function routeToOriginal(orig, file) {
        try {
            var dt = new DataTransfer();
            dt.items.add(file);
            orig.files = dt.files;
            orig.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        } catch (e) {
            return false;
        }
    }

    function makeCamInput(orig) {
        if (orig._pwaCam) return orig._pwaCam;
        var cam = document.createElement('input');
        cam.type = 'file';
        cam.accept = 'image/*';
        cam.setAttribute('capture', 'environment');
        cam.style.display = 'none';
        (orig.parentNode || document.body).insertBefore(cam, orig.nextSibling);
        cam.addEventListener('change', function () {
            if (!cam.files || !cam.files.length) return;
            if (!routeToOriginal(orig, cam.files[0])) {
                /* Fallback tres rare (pas de DataTransfer) : bascule capture
                   sur l'input d'origine puis clic. */
                orig.setAttribute('capture', 'environment');
                orig.click();
                setTimeout(function () { orig.removeAttribute('capture'); }, 1500);
            }
            cam.value = '';
        });
        orig._pwaCam = cam;
        return cam;
    }

    function camButton(cam, className, inlineStyle) {
        var b = document.createElement('button');
        b.type = 'button';
        if (className) b.className = className;
        if (inlineStyle) b.style.cssText = inlineStyle;
        b.textContent = 'Appareil photo';
        b.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            cam.click();
        });
        return b;
    }

    /* Formulaire d'AJOUT (draw) : #drawPhoto1 / #drawPhoto2 + bouton .btn-photo-upload */
    function patchDraw() {
        ['drawPhoto1', 'drawPhoto2'].forEach(function (id) {
            var orig = document.getElementById(id);
            if (!orig || orig._pwaCamPatched) return;
            var btn = null;
            document.querySelectorAll('.btn-photo-upload').forEach(function (c) {
                var oc = c.getAttribute('onclick') || '';
                if (!btn && oc.indexOf(id) >= 0) btn = c;
            });
            if (!btn) return; /* panneau pas encore rendu */
            orig._pwaCamPatched = true;
            var cam = makeCamInput(orig);
            var cb = camButton(cam, btn.className);
            btn.parentNode.insertBefore(cb, btn);
            if (/photo/i.test(btn.textContent)) btn.textContent = 'Galerie';
        });
    }

    /* Formulaire d'EDITION: #editPhotoInput1/2 dans une zone .edit-photo-empty */
    function patchEdit() {
        ['editPhotoInput1', 'editPhotoInput2'].forEach(function (id) {
            var orig = document.getElementById(id);
            if (!orig || orig._pwaCamPatched) return;
            var num = id.replace(/\D+/g, '');
            var empty = document.getElementById('editPhotoEmpty' + num);
            if (!empty) return;
            /* Carte deja regeneree (nouveau formulaire a 2 boutons) : ne pas
               dupliquer -> on marque comme traite et on s'arrete. */
            if (empty.querySelector('button')) { orig._pwaCamPatched = true; return; }
            orig._pwaCamPatched = true;
            var cam = makeCamInput(orig);
            var cb = camButton(cam, null,
                'display:block;margin:0 auto 6px;padding:6px 10px;font-size:11px;' +
                'border:1px solid #4CAF50;background:#fff;color:#2e7d32;' +
                'border-radius:6px;cursor:pointer;');
            empty.insertBefore(cb, empty.firstChild);
            var small = empty.querySelector('small');
            if (small && !/galerie/i.test(small.textContent)) small.textContent = 'Galerie';
        });
    }

    function patchAll() {
        try { patchDraw(); } catch (e) {}
        try { patchEdit(); } catch (e) {}
    }

    function boot() {
        patchAll();
        var tries = 0;
        var iv = setInterval(function () {
            patchAll();
            if (++tries > 25) clearInterval(iv);
        }, 700);
        var moTimer = null, mo = null;
        try {
            mo = new MutationObserver(function () {
                if (moTimer) return;
                moTimer = setTimeout(function () { moTimer = null; patchAll(); }, 400);
            });
            mo.observe(document.body, { childList: true, subtree: true });
            setTimeout(function () { if (mo) mo.disconnect(); }, 60000);
        } catch (e) {}
    }

    if (document.readyState === 'loading') {
        window.addEventListener('load', boot);
    } else {
        boot();
    }
})();

/* =====================================================================
   PATCH RUNTIME (2026-07) : cadastre AU-DESSUS des rasters projet.
   Le cadastre (WMS CADASTRALPARCELS) vivait dans le tilePane et se
   faisait recouvrir par les rasters projet (imageOverlay dans overlayPane
   z=400, ou tileLayer dans tilePane z=200). On le place dans un pane dedie
   a z-index 450 : au-dessus des rasters, mais SOUS les marqueurs/points
   (markerPane=600) pour qu'ils restent visibles/cliquables. Plan IGN J+1
   garde son pane baked (planIgnPane=650). Sans regeneration.
   ===================================================================== */
(function pwaCadastreOnTopPatch() {
    'use strict';
    /* Approche robuste (independante du theme) : on EPINGLE les rasters dans un
       pane bas (z250, juste au-dessus du fond de carte tilePane=200) et on remonte
       le cadastre dans un pane dedie (z450). En theme clair l'overlayPane est
       remonte a 660 -> les rasters imageOverlay y passaient AU-DESSUS du cadastre
       (450) ET du plan IGN J+1 (650). En les pinnant a 250, cadastre, plan IGN J+1,
       polygones et points repassent tous au-dessus. */
    function isCadastre(lyr) {
        try {
            if (lyr && lyr.wmsParams && lyr.wmsParams.layers &&
                String(lyr.wmsParams.layers).indexOf('CADASTRALPARCELS') >= 0) return true;
            if (lyr && lyr.options && lyr.options.layers &&
                String(lyr.options.layers).indexOf('CADASTRALPARCELS') >= 0) return true;
            if (lyr && lyr._url && String(lyr._url).indexOf('CADASTRALPARCELS') >= 0) return true;
        } catch (e) {}
        return false;
    }
    function isRaster(lyr) {
        try {
            if (lyr && lyr._rasterMeta) return true;
            if (lyr && lyr.options && lyr.options.className &&
                String(lyr.options.className).indexOf('dyn-raster') >= 0) return true;
        } catch (e) {}
        return false;
    }
    function getMap() {
        for (var k in window) {
            try {
                var w = window[k];
                if (w && w._container && w._container.classList &&
                    w._container.classList.contains('leaflet-container') && w._layers) return w;
            } catch (e) {}
        }
        return null;
    }
    function moveToPane(map, lyr, pane) {
        if (lyr.options && lyr.options.pane !== pane) {
            lyr.options.pane = pane;
            if (map.hasLayer(lyr)) { map.removeLayer(lyr); map.addLayer(lyr); }
        }
    }
    function apply(map) {
        if (!map.getPane('rasterLowPane')) {
            var pr = map.createPane('rasterLowPane');
            pr.style.zIndex = 250;  // au-dessus du fond (200), SOUS cadastre/plan IGN/points
        }
        if (!map.getPane('cadastreTopPane')) {
            var pc = map.createPane('cadastreTopPane');
            pc.style.zIndex = 450;
            pc.style.pointerEvents = 'none';
        }
        var layers = [];
        for (var id in map._layers) layers.push(map._layers[id]);
        layers.forEach(function (lyr) {
            // NE PAS deplacer le cadastre (couche WMS) : le remove/add + changement
            // de pane cassait son rendu ("clignote puis ne charge pas"). Il reste
            // dans son pane baked par le HTML. On ne remonte que les rasters.
            if (isRaster(lyr)) moveToPane(map, lyr, 'rasterLowPane');
        });
    }
    function boot() {
        var map = getMap();
        if (!map) { setTimeout(boot, 1000); return; }
        apply(map);
        /* Cadastre active plus tard, ou rasters ajoutes en differe (moveend) :
           on re-applique apres chaque ajout de couche. */
        map.on('overlayadd layeradd', function () {
            setTimeout(function () { apply(map); }, 120);
        });
    }
    if (document.readyState === 'loading') window.addEventListener('load', boot);
    else boot();
})();

/* =====================================================================
   PATCH RUNTIME (2026-07) : compression photo econome en memoire.
   Le compressImage baked lisait l'image PLEINE RESOLUTION en base64
   (readAsDataURL) + new Image + toDataURL en boucle + atob -> pic memoire
   enorme sur une photo d'appareil (12-48 Mpx) -> crash de l'onglet mobile
   -> Chrome recharge la page au clic "Sauvegarder". On remplace la fonction
   GLOBALE compressImage par une version qui decode via createImageBitmap
   (ferme le bitmap aussitot) et sort via canvas.toBlob (sans base64/atob).
   Reduit fortement le pic memoire -> plus de rechargement. Sans regen.
   ===================================================================== */
(function pwaCompressImagePatch() {
    'use strict';
    /* Photo deja reduite au choix par pwaPhotoPrecompressPatch (prefixe
       pwaopt_) : on l'envoie telle quelle, sans seconde compression. */
    function isPrecompressed(f) {
        return !!(f && f.type === 'image/jpeg' && /^pwaopt_/.test(f.name || ''));
    }
    var lite = function (file) {
            if (isPrecompressed(file)) return Promise.resolve(file);
            var MAXW = (typeof PHOTO_MAX_WIDTH !== 'undefined') ? PHOTO_MAX_WIDTH: 1200;
            var MAXH = (typeof PHOTO_MAX_HEIGHT !== 'undefined') ? PHOTO_MAX_HEIGHT: 1200;
            var Q = (typeof PHOTO_QUALITY !== 'undefined') ? PHOTO_QUALITY: 0.75;

            function canvasToBlob(c) {
                return new Promise(function (resolve) {
                    if (c.toBlob) {
                        c.toBlob(function (b) { resolve(b); }, 'image/jpeg', Q);
                    } else {
                        try {
                            var du = c.toDataURL('image/jpeg', Q), bs = atob(du.split(',')[1]);
                            var ab = new ArrayBuffer(bs.length), ia = new Uint8Array(ab);
                            for (var i = 0; i < bs.length; i++) ia[i] = bs.charCodeAt(i);
                            resolve(new Blob([ab], { type: 'image/jpeg' }));
                        } catch (e) { resolve(null); }
                    }
                });
            }
            function paint(sw, sh, drawFn) {
                var r = Math.min(1, MAXW / sw, MAXH / sh);
                var w = Math.max(1, Math.round(sw * r)), h = Math.max(1, Math.round(sh * r));
                var c = document.createElement('canvas');
                c.width = w; c.height = h;
                var ctx = c.getContext('2d');
                ctx.fillStyle = '#FFFFFF';
                ctx.fillRect(0, 0, w, h);
                drawFn(ctx, w, h);
                return canvasToBlob(c);
            }
            function viaImg() {
                return new Promise(function (resolve, reject) {
                    var url = URL.createObjectURL(file), img = new Image();
                    img.onload = function () {
                        paint(img.naturalWidth || img.width, img.naturalHeight || img.height,
                            function (ctx, w, h) { ctx.drawImage(img, 0, 0, w, h); })
                            .then(function (b) { URL.revokeObjectURL(url); resolve(b || file); });
                    };
                    img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('img')); };
                    img.src = url;
                });
            }
            if (typeof createImageBitmap === 'function') {
                /* imageOrientation explicite : redresse la photo selon l'EXIF.
                   Un navigateur qui ne connait pas l'option (Chrome < 112,
                   Safari < 16) la rejette : on retente alors sans option
                   (comportement de juillet), puis seulement le repli <img>. */
                return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () {
                    return createImageBitmap(file);
                }).then(function (bmp) {
                    return paint(bmp.width, bmp.height, function (ctx, w, h) {
                        ctx.drawImage(bmp, 0, 0, w, h);
                        if (bmp.close) bmp.close();
                    });
                }).then(function (b) { return b || file; }).catch(function () { return viaImg(); });
            }
            return viaImg();
    };
    function install() {
        if (window.compressImage === lite) return;
        window.compressImage = lite;
        window._pwaCompressLite = lite;
        window._pwaCompressPatched = true;
        console.log('[PWA] compressImage patch memoire installe');
    }
    /* Installer TOUT DE SUITE : pwa-ui.js est charge en defer, donc apres le
       script de la carte qui declare compressImage. Attendre 'load' (qui
       attend aussi les tuiles) laissait l'ancienne version base64 servir
       pendant les premieres secondes, voire minutes en reseau faible.
       On re-verifie a DOMContentLoaded et a load au cas ou une carte
       chargerait pwa-ui.js plus tot et redeclarerait la fonction ensuite. */
    install();
    document.addEventListener('DOMContentLoaded', install);
    window.addEventListener('load', install);
})();

/* =====================================================================
   PATCH RUNTIME (2026-07) : photos iPhone HEIC/HEIF acceptees a l'ajout
   ET a l'edition. Sur les cartes deja deployees, le garde-fou
   `file.type.startsWith('image/')` (dans setupPhotoInput et
   handleEditPhotoSelect) REJETTE un fichier au type MIME vide ("") : or
   l'iPhone livre parfois le .heic avec un type vide (selection via
   Fichiers, mode PWA autonome) -> alerte "selectionnez une image" et la
   photo n'est jamais enregistree. Meme accepte, un .heic n'est pas
   decodable par tous les chemins.
   Correctif sans regeneration: on intercepte le `change` des inputs photo
   EN PHASE DE CAPTURE (sur document, donc AVANT les handlers baked). Si le
   fichier est HEIC/HEIF ou de type inconnu, on le transcode en JPEG via
   createImageBitmap (decodeur systeme iOS ; repli <img>), on reinjecte le
   JPEG dans l'input (DataTransfer, comme le patch appareil photo) puis on
   redispatch le change -> les handlers baked voient un image/jpeg standard
   (garde-fou OK, apercu OK, compression OK). Si le decodage echoue vraiment
   -> message clair (au lieu d'un echec muet). Les JPEG/PNG normaux passent
   sans etre touches (aucun impact sur le chemin qui marche deja).
   ===================================================================== */
(function pwaHeicPhotoPatch() {
    'use strict';
    var PHOTO_INPUT_IDS = { drawPhoto1: 1, drawPhoto2: 1, editPhotoInput1: 1, editPhotoInput2: 1 };
    var MAX_DIM = 4096;          // borne anti-limite canvas iOS
    var JPEG_Q = 0.9;
    var normalized = (typeof WeakSet === 'function') ? new WeakSet() : null;

    function needsNormalize(f) {
        var t = (f && f.type || '').toLowerCase();
        var n = (f && f.name || '').toLowerCase();
        if (t.indexOf('heic') >= 0 || t.indexOf('heif') >= 0) return true;
        if (/\.(heic|heif)$/.test(n)) return true;
        if (t === '') return true;      // type inconnu (souvent .heic sur iPhone) -> on tente le transcodage
        return false;
    }

    function canvasToJpegBlob(c) {
        return new Promise(function (resolve, reject) {
            if (c.toBlob) {
                c.toBlob(function (b) { if (b) resolve(b); else reject(new Error('toBlob null')); }, 'image/jpeg', JPEG_Q);
            } else {
                try {
                    var du = c.toDataURL('image/jpeg', JPEG_Q), bs = atob(du.split(',')[1]);
                    var ab = new ArrayBuffer(bs.length), ia = new Uint8Array(ab);
                    for (var i = 0; i < bs.length; i++) ia[i] = bs.charCodeAt(i);
                    resolve(new Blob([ab], { type: 'image/jpeg' }));
                } catch (e) { reject(e); }
            }
        });
    }

    function paint(sw, sh, drawFn) {
        var r = Math.min(1, MAX_DIM / sw, MAX_DIM / sh);
        var w = Math.max(1, Math.round(sw * r)), h = Math.max(1, Math.round(sh * r));
        var c = document.createElement('canvas');
        c.width = w; c.height = h;
        var ctx = c.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, w, h);
        drawFn(ctx, w, h);
        return canvasToJpegBlob(c);
    }

    function viaImg(file) {
        return new Promise(function (resolve, reject) {
            var url = URL.createObjectURL(file), img = new Image();
            img.onload = function () {
                paint(img.naturalWidth || img.width, img.naturalHeight || img.height,
                    function (ctx, w, h) { ctx.drawImage(img, 0, 0, w, h); })
                    .then(function (b) { URL.revokeObjectURL(url); resolve(b); })
                    .catch(function (e) { URL.revokeObjectURL(url); reject(e); });
            };
            img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('img decode')); };
            img.src = url;
        });
    }

    function toJpegBlob(file) {
        if (typeof createImageBitmap === 'function') {
            return createImageBitmap(file).then(function (bmp) {
                return paint(bmp.width, bmp.height, function (ctx, w, h) {
                    ctx.drawImage(bmp, 0, 0, w, h);
                    if (bmp.close) bmp.close();
                });
            }).catch(function () { return viaImg(file); });
        }
        return viaImg(file);
    }

    function jpegName(name) {
        return String(name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
    }

    function normalizeToJpegFile(file) {
        return toJpegBlob(file).then(function (blob) {
            var nm = jpegName(file.name);
            try { return new File([blob], nm, { type: 'image/jpeg' }); }
            catch (e) { try { blob.name = nm; } catch (e2) {} return blob; }  // repli si File() indisponible
        });
    }

    function setInputFile(inp, file) {
        var dt = new DataTransfer();
        dt.items.add(file);
        inp.files = dt.files;   // leve si non supporte -> attrape en amont
    }

    function onChangeCapture(e) {
        var inp = e.target;
        if (!inp || inp.tagName !== 'INPUT' || inp.type !== 'file') return;
        if (!PHOTO_INPUT_IDS[inp.id]) return;
        if (!inp.files || !inp.files.length) return;
        var f = inp.files[0];
        if (normalized && normalized.has(f)) return;   // deja transcode par nous -> laisser passer
        if (!needsNormalize(f)) return;                 // JPEG/PNG normal -> laisser passer intact
        /* On bloque les handlers baked pour CE tour, on transcode, puis on
           redispatch un change avec le JPEG en place. */
        e.stopImmediatePropagation();
        e.preventDefault();
        normalizeToJpegFile(f).then(function (jpg) {
            if (normalized && (typeof File === 'function') && jpg instanceof File) normalized.add(jpg);
            try {
                setInputFile(inp, jpg);
            } catch (err) {
                /* DataTransfer indisponible: on ne peut pas reinjecter -> on
                   previent plutot que d'echouer en silence. */
                try { inp.value = ''; } catch (e2) {}
                alert("Photo iPhone (HEIC) non prise en charge par ce navigateur.\n"
                    + "Reglages iPhone > Appareil photo > Formats > \"Le plus compatible\".");
                return;
            }
            inp.dispatchEvent(new Event('change', { bubbles: true }));
        }).catch(function () {
            try { inp.value = ''; } catch (e2) {}
            alert("Cette photo (format iPhone HEIC) n'a pas pu etre lue.\n"
                + "Sur l'iPhone: Reglages > Appareil photo > Formats > \"Le plus compatible\", "
                + "ou choisissez la photo depuis la galerie.");
        });
    }

    function boot() {
        if (window._pwaHeicPatched) return;
        window._pwaHeicPatched = true;
        document.addEventListener('change', onChangeCapture, true);
        console.log('[PWA] patch photos HEIC installe');
    }
    if (document.readyState === 'loading') window.addEventListener('load', boot);
    else boot();
})();

/* =====================================================================
   PATCH RUNTIME (2026-07) : noms de projets a jour (renommage admin).
   Les noms sont figes dans PROJETS_DISPONIBLES a la generation du HTML ;
   un renommage depuis l'admin ne s'y refletait pas (il faudrait regenerer).
   On relit les noms actuels depuis la table `projets` (lecture publique RLS)
   par les IDs deja presents, et on met a jour la whitelist + les selecteurs
   + le libelle du projet actif. Sans regeneration.
   ===================================================================== */
(function pwaProjetNamesRefresh() {
    'use strict';
    function refresh() {
        var SU = window.SUPABASE_URL, SK = window.SUPABASE_KEY;
        if (!SU || !SK) return;
        var list = (typeof window.PROJETS_DISPONIBLES !== 'undefined') ? window.PROJETS_DISPONIBLES: null;
        if (!list || !list.length) return;
        var ids = list.map(function (p) { return p && p.id; })
                      .filter(function (id) { return id != null && !isNaN(parseInt(id, 10)) && id > 0; });
        if (!ids.length) return;
        fetch(SU + '/rest/v1/projets?select=id,nom&id=in.(' + ids.join(',') + ')', {
            headers: { 'apikey': SK, 'Authorization': 'Bearer ' + SK }
        }).then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
            if (!rows || !rows.length) return;
            var byId = {};
            rows.forEach(function (row) { if (row && row.id != null) byId[row.id] = row.nom; });
            var changed = false;
            list.forEach(function (p) {
                if (p && byId.hasOwnProperty(p.id) && byId[p.id] && p.nom !== byId[p.id]) {
                    p.nom = byId[p.id]; changed = true;
                }
            });
            if (!changed) return;
            /* Nom du projet actif */
            try {
                if (typeof window.PROJET_ID !== 'undefined' && window.PROJET_ID > 0 && byId[window.PROJET_ID]) {
                    window.PROJET_NOM = byId[window.PROJET_ID];
                    if (typeof window.DRAWING_PROJET_NOM !== 'undefined') window.DRAWING_PROJET_NOM = byId[window.PROJET_ID];
                    var nomEl = document.getElementById('projetActuelNom');
                    if (nomEl) nomEl.textContent = window.PROJET_NOM;
                }
            } catch (e) {}
            /* Texte des options des selecteurs (par value = id) */
            ['projetSelect', 'projetSelect2'].forEach(function (sid) {
                var sel = document.getElementById(sid);
                if (!sel) return;
                for (var i = 0; i < sel.options.length; i++) {
                    var v = parseInt(sel.options[i].value, 10);
                    if (byId.hasOwnProperty(v) && byId[v]) sel.options[i].textContent = byId[v];
                }
            });
            /* Reconstruire proprement via les fonctions existantes si dispo */
            try { if (typeof window.loadProjets === 'function') window.loadProjets(); } catch (e) {}
            try { if (typeof window.chargerListeProjets2 === 'function') window.chargerListeProjets2(); } catch (e) {}
            console.log('[PWA] Noms de projets rafraichis (' + rows.length + ')');
        }).catch(function () {});
    }
    if (document.readyState === 'complete') setTimeout(refresh, 800);
    else window.addEventListener('load', function () { setTimeout(refresh, 800); });
})();

/* =====================================================================
   PATCH RUNTIME (2026-07) : projet par defaut 100% pilote depuis l'admin.
   PROJETS_DISPONIBLES est fige dans le HTML a la generation ; le code
   embarque n'applique le defaut QUE dans la whitelist (test inWl) et
   laisse le localStorage (dernier projet OUVERT sur l'appareil) gagner.
   Ici, a CHAQUE chargement, on decide cote serveur, en gagnant sur le
   localStorage ET la whitelist:
     1. si projet_override (admin) est defini -> ce projet ;
     2. sinon mode "auto" -> default_projet_for_carte = dernier projet
        MODIFIE (le plus actif) associe a la carte ;
     3. si aucun des deux -> on ne touche a rien (comportement embarque).
   NB: on ne MUTE PAS PROJETS_DISPONIBLES (le hash de carte, donc la cle
   localStorage, en depend) ; changeProjet tolere un id hors whitelist et
   ajoute lui-meme l'option manquante au select.
   ===================================================================== */
(function pwaForceDefaultProjet() {
    'use strict';
    function _carteHash() {
        var list = (typeof window.PROJETS_DISPONIBLES !== 'undefined' && window.PROJETS_DISPONIBLES) || [];
        var ids = list.map(function (p) { return p && p.id; })
                      .filter(function (id) { return id != null && !isNaN(parseInt(id, 10)) && id > 0; })
                      .sort(function (a, b) { return a - b; }).join(',');
        var h = 0;
        for (var i = 0; i < ids.length; i++) h = ((h << 5) - h + ids.charCodeAt(i)) | 0;
        return Math.abs(h).toString(36);
    }
    function _headers() {
        return { 'Content-Type': 'application/json', 'apikey': window.SUPABASE_KEY, 'Authorization': 'Bearer ' + window.SUPABASE_KEY };
    }
    /* Choix fait a la main dans le selecteur de projet : l'admin ne doit
       plus le remplacer apres coup (reprise tardive d'une requete lente). */
    var _choixManuel = false;
    document.addEventListener('change', function (e) {
        if (e.isTrusted && e.target && /^projetSelect/.test(e.target.id || '')) _choixManuel = true;
    }, true);
    /* Delai maximal (une requete bloquee sur mobile n'aboutissait jamais)
       et une reprise : le 2026-10-09, default_projet_for_carte a deja
       renvoye "statement timeout" (57014). */
    function _json(url, opts) {
        var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
        var t = ctl ? setTimeout(function () { ctl.abort(); }, 8000) : null;
        if (ctl) opts.signal = ctl.signal;
        return fetch(url, opts).then(function (r) {
            if (t) clearTimeout(t);
            return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status));
        }, function (e) { if (t) clearTimeout(t); throw e; });
    }
    function _essais(fn, n, attente) {
        return fn().catch(function () {
            if (n <= 1) return null;
            return new Promise(function (ok) { setTimeout(ok, attente); })
                .then(function () { return _essais(fn, n - 1, attente * 2); });
        });
    }
    function _rpc(fn, hash) {
        return _essais(function () {
            return _json(window.SUPABASE_URL + '/rest/v1/rpc/' + fn, {
                method: 'POST', headers: _headers(), body: JSON.stringify({ p_hash: hash })
            });
        }, 2, 1500);
    }
    /* Ligne de la table cartes retrouvee par l'ADRESSE de la page (unique
       par fichier). Le hash seul ne suffit pas : Barrettali, Barrettali6 et
       Prospection-GravuresRuspestre-2025 ont le meme jeu de projets, et le
       hash de _carteHash (sans 0 ni -1) differe du hash cuit sur 4 cartes. */
    function _ligneCarte() {
        var url = location.origin + location.pathname;
        return _essais(function () {
            return _json(window.SUPABASE_URL + '/rest/v1/cartes?select=hash,default_state&url_github=eq.'
                + encodeURIComponent(url), { headers: _headers() });
        }, 2, 1500).then(function (rows) { return (rows && rows.length === 1) ? rows[0] : null; });
    }
    function _applyProjet(pid, mode) {
        pid = parseInt(pid, 10);
        if (!pid || pid <= 0 || _choixManuel) return;
        /* Une seule ouverture : la restauration differee du code cuit
           (lastProjet_<hash> hors liste blanche) ne doit pas repasser
           derriere celle-ci (meme projet ouvert deux fois, ou projet admin
           ecrase alors que l'appareil n'a pas de souvenir valide). */
        window._pendingProjetRestore = null;
        if (typeof window.PROJET_ID !== 'undefined' && window.PROJET_ID === pid) return;  // deja actif
        var wl = (typeof window.PROJETS_DISPONIBLES !== 'undefined' && window.PROJETS_DISPONIBLES) || [];
        var found = wl.filter(function (p) { return p && p.id == pid; })[0];
        function go(nom) {
            try { window.changeProjet(pid, nom); } catch (e) {}
            console.log('[PWA] Projet par defaut (' + mode + ') : ' + nom + ' (ID ' + pid + ')');
        }
        if (found && found.nom) { go(found.nom); return; }
        fetch(window.SUPABASE_URL + '/rest/v1/projets?select=id,nom&id=eq.' + pid, { headers: _headers() })
            .then(function (r) { return r.ok ? r.json() : []; })
            .then(function (rows) { go((rows && rows[0] && rows[0].nom) ? rows[0].nom: ('Projet ' + pid)); })
            .catch(function () { try { window.changeProjet(pid); } catch (e2) {} });
    }
    /* Souvenir de l'appareil : meme cle que le code cuit, lastProjet_<hash>
       avec le hash CUIT (tous les ids, 0 et -1 compris). Ecrit par la carte
       quand on charge un projet avec le bouton de chargement. */
    function _souvenirLocal() {
        try {
            var list = (typeof window.PROJETS_DISPONIBLES !== 'undefined' && window.PROJETS_DISPONIBLES) || [];
            var ids = list.map(function (p) { return p && p.id; })
                          .filter(function (id) { return id != null; })
                          .sort(function (a, b) { return a - b; }).join(',');
            var h = 0;
            for (var i = 0; i < ids.length; i++) h = ((h << 5) - h + ids.charCodeAt(i)) | 0;
            var raw = localStorage.getItem('lastProjet_' + Math.abs(h).toString(36));
            var o = raw ? JSON.parse(raw) : null;
            return (o && o.id) ? o : null;
        } catch (e) { return null; }
    }
    function apply() {
        if (!window.SUPABASE_URL || !window.SUPABASE_KEY || typeof window.changeProjet !== 'function') { setTimeout(apply, 800); return; }
        var loc = _souvenirLocal();
        if (loc) {
            var lpid = parseInt(loc.id, 10);
            var wl0 = (typeof window.PROJETS_DISPONIBLES !== 'undefined' && window.PROJETS_DISPONIBLES) || [];
            if (wl0.some(function (p) { return p && p.id == lpid; })) {
                console.log('[PWA] Projet : souvenir local (ID ' + lpid + '), reglage admin non applique');
                return;   // le code cuit l'a deja restaure au demarrage
            }
            /* Hors liste blanche : le code cuit ne le restaure que s'il est
               associe a la carte. On l'ouvre nous-memes s'il existe encore ;
               sinon (projet supprime) on revient au reglage admin. */
            _essais(function () {
                return _json(window.SUPABASE_URL + '/rest/v1/projets?select=id&id=eq.' + lpid, { headers: _headers() });
            }, 2, 1500).then(function (rows) {
                if (rows && rows.length) _applyProjet(lpid, 'souvenir local');
                else admin();
            });
            return;
        }
        admin();
    }
    function admin() {
        _ligneCarte().then(function (ligne) {
            var hash = ligne ? ligne.hash : _carteHash();
            if (!hash) return;
            var etat = ligne ? Promise.resolve(ligne.default_state || {}) : _rpc('carte_default_state', hash);
            return etat.then(function (state) {
                var ov = state && state.projet_override;
                if (ov) { _applyProjet(ov, 'override admin'); return; }   // 1. projet epingle
                // 2. mode auto -> dernier projet modifie (le plus actif)
                return _rpc('default_projet_for_carte', hash).then(function (smart) {
                    if (smart) _applyProjet(smart, 'auto: dernier modifie');
                    // 3. sinon: rien (comportement embarque)
                });
            });
        }).catch(function () {});
    }
    if (document.readyState === 'complete') setTimeout(apply, 900);
    else window.addEventListener('load', function () { setTimeout(apply, 900); });
})();

/* ============================================================
   Patch runtime: filtre "Periode" dans le panneau Elements
   (au meme titre que Categorie / Couleur / Commune).
   Lit le champ f.periode. TOTALEMENT NEUTRE pour les projets
   sans periode. Idempotent avec la version source.
   ============================================================ */
(function () {
    function getPeriodeForFeature(f) {
        return (f && f.periode && String(f.periode).trim()) ? f.periode: 'Non definie';
    }
    function populatePeriode(full) {
        var sel = document.getElementById('cfPeriodeSelect');
        if (!sel) return;
        var counts = {};
        (full || []).forEach(function (f) {
            var p = getPeriodeForFeature(f);
            counts[p] = (counts[p] || 0) + 1;
        });
        var cur = sel.value;
        var html = '<option value="">Toutes</option>';
        Object.keys(counts).sort().forEach(function (p) {
            html += '<option value="' + p + '"' + (p === cur ? ' selected' : '') + '>' + p + ' (' + counts[p] + ')</option>';
        });
        sel.innerHTML = html;
    }
    function injectRow() {
        if (document.getElementById('cfPeriodeSelect')) return;
        var communeSelect = document.getElementById('cfCommuneSelect');
        if (!communeSelect) return;
        var communeRow = communeSelect.closest('div');
        var row = document.createElement('div');
        row.style.cssText = 'padding:5px 10px; display:flex; align-items:center; gap:8px; border-top:1px solid #eee;';
        row.innerHTML =
            '<label style="font-size:11px; color:#888; min-width:55px;">Periode</label>' +
            '<select id="cfPeriodeSelect" style="flex:1; min-width:100px; font-size:11px; padding:4px 6px; border:1px solid #ddd; border-radius:4px; background:#fff;">' +
            '<option value="">Toutes</option></select>';
        if (communeRow && communeRow.parentNode) {
            communeRow.parentNode.insertBefore(row, communeRow.nextSibling);
        } else {
            communeSelect.parentNode.appendChild(row);
        }
        document.getElementById('cfPeriodeSelect').addEventListener('change', function () {
            window.currentPeriodeFilter = this.value;
            window.refreshCustomFeaturesList();
        });
    }
    function tryWrap() {
        if (window.__periodePatched) return true;
        if (typeof window.refreshCustomFeaturesList !== 'function') return false;
        window.__periodePatched = true;
        window.currentPeriodeFilter = window.currentPeriodeFilter || '';
        var orig = window.refreshCustomFeaturesList;
        window.refreshCustomFeaturesList = function () {
            var full = window.customFeaturesData || [];
            var hasP = full.some(function (f) { return f && f.periode && String(f.periode).trim(); });
            if (hasP) injectRow();
            var selEl = document.getElementById('cfPeriodeSelect');
            if (selEl && selEl.closest('div')) selEl.closest('div').style.display = hasP ? '' : 'none';
            var pf = hasP ? window.currentPeriodeFilter: '';
            if (pf) {
                window.customFeaturesData = full.filter(function (f) {
                    return getPeriodeForFeature(f) === pf;
                });
            }
            try { orig.apply(this, arguments); }
            finally { if (pf) window.customFeaturesData = full; }
            if (hasP) populatePeriode(full);
        };
        return true;
    }
    var tries = 0;
    var iv = setInterval(function () {
        tries++;
        if (tryWrap() || tries > 120) clearInterval(iv);
    }, 800);
})();

/* ============================================================
   Reduction du "flash" charge-puis-masque: applique l'etat par
   defaut des calques DES QUE dispo (au lieu d'attendre 1,5 s).
   Utilise la logique existante de la carte (aucun regen requis).
   ============================================================ */
(function () {
    var tries = 0;
    var iv = setInterval(function () {
        tries++;
        if (window._lastDefaultLayers && typeof window.applyDefaultLayerState === 'function') {
            try { window.applyDefaultLayerState(window._lastDefaultLayers); } catch (e) {}
        }
        if (tries > 12) clearInterval(iv);  // ~1.8s puis le code de la carte + l'observer prennent le relais
    }, 150);
})();

/* ============================================================
   Sauts de ligne dans la description du panneau detail:
   la description (custom_features) est injectee en textContent
   et le CSS de la carte ne conserve pas les retours a la ligne.
   Ce style cible uniquement #detailDescription (pre-line) pour
   afficher les fiches structurees (ex. enceintes Mazet, projet 71)
   sans regenerer les cartes. Benefice pour tous les projets.
   ============================================================ */
(function () {
    function inject() {
        if (document.getElementById('pwaDescPreLine')) return true;
        if (!document.head) return false;
        var st = document.createElement('style');
        st.id = 'pwaDescPreLine';
        st.textContent = '#detailDescription{white-space:pre-line;}';
        document.head.appendChild(st);
        return true;
    }
    if (!inject()) {
        var tries = 0;
        var iv = setInterval(function () {
            tries++;
            if (inject() || tries > 40) clearInterval(iv);
        }, 250);
    }
})();

/* ============================================================
   Images complementaires via URL dans la description:
   toute URL d'image (jpg/png/webp/gif) presente dans la
   description d'un element personnalise est retiree du texte
   affiche et ajoutee a la galerie Photos du panneau detail
   (ex. plan de l'enceinte, projet 71 Mazet). Meme logique que
   le retrait des liens Sketchfab fait par les cartes.
   NB: les callbacks MutationObserver s'executent apres le
   remplissage complet du panneau (microtask), donc apres le
   reset de #detailPhotos par la carte.
   ============================================================ */
(function () {
    var IMG_RE = /https?:\/\/[^\s"']+\.(?:jpe?g|png|webp|gif)(?:\?[^\s"']*)?/gi;
    function process() {
        var d = document.getElementById('detailDescription');
        var ph = document.getElementById('detailPhotos');
        var sec = document.getElementById('detailPhotosSection');
        if (!d || !ph || !sec) return;
        var txt = d.textContent || '';
        var urls = txt.match(IMG_RE);
        if (!urls || !urls.length) return;
        var cleaned = txt;
        urls.forEach(function (u) { cleaned = cleaned.replace(u, ''); });
        // retire les labels devenus orphelins (ex. "Plan de l'enceinte (these) :")
        cleaned = cleaned.replace(/^[ \t]*[^\n]*?:\s*$/gm, function (m) {
            return /plan|photo|image|illustration/i.test(m) ? '' : m;
        });
        cleaned = cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        d.textContent = cleaned; // re-declenche l'observer ; plus d'URL -> stop
        urls.forEach(function (u) {
            if (ph.querySelector('img[src="' + u + '"]')) return;
            var img = document.createElement('img');
            img.src = u;
            img.className = 'detail-photo';
            img.alt = 'Illustration';
            img.title = 'Illustration liee (description)';
            img.onclick = function () { window.open(this.src, '_blank'); };
            ph.appendChild(img);
        });
        sec.style.display = 'block';
    }
    function arm() {
        var d = document.getElementById('detailDescription');
        if (!d) return false;
        new MutationObserver(process).observe(d, { childList: true, characterData: true, subtree: true });
        process();
        return true;
    }
    if (!arm()) {
        var tries = 0;
        var iv = setInterval(function () {
            tries++;
            if (arm() || tries > 40) clearInterval(iv);
        }, 250);
    }
})();

/* ============================================================
   Panneau detail MODERNE (#modernDetailBody, openCfDetail) :
   1) sauts de ligne dans la description (les cartes generees
      l'injectent en escapeHtml sans white-space:pre-line) ;
   2) URLs d'images dans la description -> ajoutees a la galerie
      Photos du panneau (lightbox si dispo), URL et label retires
      du texte. Complement du patch equivalent du panneau detail
      "voir +" (#detailDescription) plus haut.
   ============================================================ */
(function () {
    var IMG_RE = /https?:\/\/[^\s"'<>]+\.(?:jpe?g|png|webp|gif)(?:\?[^\s"'<>]*)?/gi;
    /* CSS: retours a la ligne dans le bloc description du panneau moderne */
    function injectCss() {
        if (document.getElementById('pwaModernDescPreLine')) return;
        if (!document.head) return;
        var st = document.createElement('style');
        st.id = 'pwaModernDescPreLine';
        st.textContent = '#modernDetailBody .detail-section div[style*="faf7f2"]{white-space:pre-line;}'
            /* consigne "Cliquer pour agrandir" : discrete, sous la galerie (classe sans CSS dans les cartes) */
            + '#modernDetailBody .napoleon-crop-hint{font-size:10px;color:#9aa3b5;font-style:italic;'
            + 'text-align:center;margin:4px 0 0;line-height:1.3;}';
        document.head.appendChild(st);
    }
    function process() {
        var body = document.getElementById('modernDetailBody');
        if (!body) return;
        var desc = body.querySelector('.detail-section div[style*="faf7f2"]');
        if (!desc) return;
        var txt = desc.textContent || '';
        var urls = txt.match(IMG_RE);
        if (!urls || !urls.length) return;
        var cleaned = txt;
        urls.forEach(function (u) { cleaned = cleaned.replace(u, ''); });
        cleaned = cleaned.replace(/^[ \t]*[^\n]*?:\s*$/gm, function (m) {
            return /plan|photo|image|illustration/i.test(m) ? '' : m;
        });
        cleaned = cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        desc.textContent = cleaned;
        /* galerie photos: section existante ou creee */
        var gal = body.querySelector('.cf-photos');
        if (!gal) {
            var sec = document.createElement('div');
            sec.className = 'detail-section';
            sec.innerHTML = '<div class="detail-section-title">Photos</div><div class="cf-photos"></div>';
            body.appendChild(sec);
            gal = sec.querySelector('.cf-photos');
        }
        /* liste complete pour la lightbox = photos deja presentes + nouvelles */
        // getAttribute et non .src : sur une <img> sans src, .src renvoie l'URL
        // de la page, qui polluait la liste passee a la visionneuse. (_galSrcFix)
        var existing = [].slice.call(gal.querySelectorAll('img')).map(function (i) {
            return i.getAttribute('src') || '';
        }).filter(function (v) { return !!v; });
        var all = existing.concat(urls.filter(function (u) { return existing.indexOf(u) === -1; }));
        /* la consigne "Cliquer pour agrandir" reste EN DERNIER: inserer les images avant elle */
        var hint = gal.querySelector('.napoleon-crop-hint');
        urls.forEach(function (u) {
            if (gal.querySelector('img[src="' + u + '"]')) return;
            var img = document.createElement('img');
            img.src = u;
            img.className = 'cf-photo-img';
            img.alt = 'Illustration';
            img.onclick = function () {
                if (typeof window.openPhotoLightbox === 'function') {
                    window.openPhotoLightbox(all, all.indexOf(u));
                } else {
                    window.open(u, '_blank');
                }
            };
            if (hint) gal.insertBefore(img, hint);
            else gal.appendChild(img);
        });
    }
    function arm() {
        var body = document.getElementById('modernDetailBody');
        if (!body) return false;
        injectCss();
        new MutationObserver(process).observe(body, { childList: true, subtree: true });
        process();
        return true;
    }
    if (!arm()) {
        var tries = 0;
        var iv = setInterval(function () {
            tries++;
            injectCss();
            if (arm() || tries > 40) clearInterval(iv);
        }, 250);
    }
})();

/* =====================================================================
   PATCH RUNTIME (2026-10) : photo reduite DES SON CHOIX (ajout + edition).
   Constat (diagnostic du 2026-10-09) : sur Android, la page se rechargeait
   parfois au clic "Sauvegarder" avec des photos prises a l'appareil. La
   carte occupe deja plusieurs centaines de Mo ; a la sauvegarde, chaque
   photo pleine resolution (12 Mpx et plus) etait decodee pour la
   compression, pendant que les apercus gardaient la photo entiere en
   base64 -> manque de memoire -> l'onglet est tue puis recharge.
   Correctif sans regeneration : on intercepte le `change` des inputs photo
   en phase de capture (apres pwaHeicPhotoPatch, enregistre plus haut), on
   reduit la photo a 1200 px JPEG (reglage de la carte, via le
   compressImage econome) et on reinjecte ce petit fichier (prefixe
   pwaopt_) AVANT les handlers de la carte. L'apercu et l'envoi ne
   manipulent plus que quelques centaines de Ko, et compressImage le laisse
   passer tel quel. Une photo de plus de 10 Mo reste refusee par la carte, comme avant. Si
   la reduction echoue ou ne gagne rien, le fichier d'origine est transmis
   intact (comportement precedent). Un enregistrement demande pendant la
   reduction attend la photo.
   ===================================================================== */
(function pwaPhotoPrecompressPatch() {
    'use strict';
    var PHOTO_INPUT_IDS = { drawPhoto1: 1, drawPhoto2: 1, editPhotoInput1: 1, editPhotoInput2: 1 };
    var MIN_BYTES = 350 * 1024;          // en dessous, rien a gagner
    /* Au-dela, la carte refuse la photo (alerte "max 10MB") sans la
       decoder : on lui laisse ce refus. Une photo de 50 a 200 Mpx
       decodee pese 200 a 800 Mo et ferait tuer l'onglet des le choix. */
    var MAX_BYTES = 10 * 1024 * 1024;
    var queue = Promise.resolve();       // une seule reduction a la fois
    var pending = 0, waiters = [];

    function skip(f) {
        if (!f) return true;
        if (/^pwaopt_/.test(f.name || '')) return true;
        var t = (f.type || '').toLowerCase();
        /* type vide / HEIC : affaire de pwaHeicPhotoPatch (qui repasse ici
           avec un JPEG) ; non-image : la carte affiche son alerte. */
        if (t.indexOf('image/') !== 0) return true;
        if (t === 'image/gif' || t === 'image/svg+xml') return true;
        return f.size < MIN_BYTES || f.size > MAX_BYTES;
    }

    function bump(inp) { inp._pwaoptSeq = (inp._pwaoptSeq || 0) + 1; return inp._pwaoptSeq; }

    function begin() { pending++; busyUi(); }
    function end() {
        pending = Math.max(0, pending - 1);
        busyUi();
        if (pending) return;
        var w = waiters; waiters = [];
        w.forEach(function (fn) { try { fn(); } catch (e) {} });
    }
    function whenIdle(fn) { if (!pending) fn(); else waiters.push(fn); }

    function onChangeCapture(e) {
        var inp = e.target;
        if (!inp || inp.tagName !== 'INPUT' || inp.type !== 'file') return;
        if (!PHOTO_INPUT_IDS[inp.id]) return;
        if (inp._pwaoptRedispatch) return;          // notre propre change : laisser passer
        if (!inp.files || !inp.files.length) return; // selecteur annule : rien a faire
        /* Tout nouveau choix (meme laisse passer tel quel) rend caduque une
           reduction encore en cours sur cet input. */
        var seq = bump(inp);
        var f = inp.files[0];
        if (skip(f)) return;
        var lite = window._pwaCompressLite;
        if (typeof lite !== 'function' || typeof DataTransfer !== 'function') return;

        e.stopImmediatePropagation();
        e.preventDefault();
        begin();
        /* Le resultat ne s'applique que si rien n'a change depuis : retrait
           ou nouveau choix incrementent _pwaoptSeq. Un input vide a seq
           egal vient d'un selecteur annule (Chrome vide alors la selection) :
           on y remet la photo choisie. */
        function current() {
            if (inp._pwaoptSeq !== seq) return false;
            if (!inp.files || !inp.files.length) return true;
            var g = inp.files[0];
            return g === f || (g.name === f.name && g.size === f.size && g.lastModified === f.lastModified);
        }
        function inject(file) {
            try {
                var dt = new DataTransfer();
                dt.items.add(file);
                inp.files = dt.files;
            } catch (err) { /* Safari < 14.1 : DataTransfer non constructible -> fichier d'origine */ }
            redispatch(inp);
        }
        queue = queue.then(function () {
            if (inp._pwaoptSeq !== seq) return null;   // deja caduque : ne pas decoder pour rien
            return lite(f);
        }).then(function (blob) {
            if (!current()) return;
            if (!blob || blob === f || !(blob.size > 0) || blob.size >= f.size) { inject(f); return; }
            var nm = 'pwaopt_' + String(f.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
            var out;
            try { out = new File([blob], nm, { type: 'image/jpeg', lastModified: f.lastModified || Date.now() }); }
            catch (err) { out = f; }
            inject(out);
        }).catch(function () {
            try { if (current()) inject(f); } catch (err) {}
        }).then(end, end);
    }

    /* dispatchEvent est synchrone : le drapeau couvre tous les handlers du
       change redistribue, ce qui exclut toute boucle. */
    function redispatch(inp) {
        inp._pwaoptRedispatch = true;
        try { inp.dispatchEvent(new Event('change', { bubbles: true })); }
        finally { inp._pwaoptRedispatch = false; }
    }

    /* Retrait d'une photo, ouverture ou fermeture de la fenetre d'edition :
       la carte vide l'input sans emettre de change ; on rend caduque toute
       reduction en cours pour qu'elle ne fasse pas revenir la photo. */
    function bumpIds(ids) {
        ids.forEach(function (id) { var i = document.getElementById(id); if (i) bump(i); });
    }
    function wrap(name, idsFor) {
        var o = window[name];
        if (typeof o !== 'function' || o._pwaoptWrapped) return;
        var w = function () {
            try { bumpIds(idsFor.apply(null, arguments)); } catch (e) {}
            return o.apply(this, arguments);
        };
        w._pwaoptWrapped = true;
        window[name] = w;
    }
    function editIds() { return ['editPhotoInput1', 'editPhotoInput2']; }

    /* Enregistrer pendant une reduction aurait envoye le point SANS sa
       photo : le clic est retenu, puis rejoue des que la photo est prete. */
    function saveButton(el) {
        var b = el && el.closest ? el.closest('button, [onclick]') : null;
        if (!b) return null;
        if (b.id === 'btnSaveCustom') return b;
        return /saveDrawnFeatures\s*\(/.test(b.getAttribute('onclick') || '') ? b : null;
    }
    function onClickCapture(e) {
        if (!pending) return;
        var b = saveButton(e.target);
        if (!b) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        var MSG = 'Préparation de la photo…';
        var drawSave = b.id !== 'btnSaveCustom' && typeof window.updateDrawStatus === 'function';
        if (drawSave) { try { window.updateDrawStatus(MSG, 'loading'); } catch (err) {} }
        if (b._pwaoptWaiting) return;
        b._pwaoptWaiting = true;
        whenIdle(function () {
            b._pwaoptWaiting = false;
            setTimeout(function () {
                b.click();
                /* Clic rejoue refuse par la carte (ex. contributeur vide) :
                   ne pas laisser notre message en place. */
                var st = document.getElementById('drawStatus');
                if (drawSave && st && st.textContent === MSG) {
                    try { window.updateDrawStatus('', 'ok'); } catch (err) {}
                }
            }, 0);
        });
    }

    /* Message discret pendant la reduction (une a quelques secondes sur
       telephone), pour ne pas laisser croire que la photo est perdue. */
    function busyUi() {
        var el = document.getElementById('pwaPhotoBusy');
        if (!pending) { if (el) el.remove(); return; }
        if (el || !document.body) return;
        el = document.createElement('div');
        el.id = 'pwaPhotoBusy';
        el.textContent = 'Préparation de la photo…';
        el.setAttribute('role', 'status');
        el.style.cssText = 'position:fixed;left:50%;top:calc(env(safe-area-inset-top, 0px) + 12px);'
            + 'transform:translateX(-50%);z-index:100000;padding:8px 14px;border-radius:18px;'
            + 'background:rgba(0,0,0,.78);color:#fff;font:13px/1.3 system-ui,sans-serif;pointer-events:none;';
        document.body.appendChild(el);
    }

    function boot() {
        if (window._pwaPrecompressPatched) return;
        window._pwaPrecompressPatched = true;
        document.addEventListener('change', onChangeCapture, true);
        document.addEventListener('click', onClickCapture, true);
        wrap('removePhoto', function (n) { return ['drawPhoto' + n]; });
        wrap('removeEditPhoto', function (n) { return ['editPhotoInput' + n]; });
        wrap('openEditCustomModal', editIds);
        wrap('closeEditCustomModal', editIds);
        console.log('[PWA] patch photos reduites au choix installe');
    }
    /* Meme moment que pwaHeicPhotoPatch, pour s'enregistrer APRES lui. */
    if (document.readyState === 'loading') window.addEventListener('load', boot);
    else boot();
})();

/* =====================================================================
   PATCH RUNTIME (2026-10) : pas de "tirer pour actualiser".
   Dans un onglet Chrome Android ou Safari iOS, un glissement vers le bas
   alors que la page est en haut (par exemple depuis l'en-tete du panneau
   de saisie) rechargeait la carte et effacait la saisie. Le bouton
   d'actualisation du badge reste disponible.
   ===================================================================== */
(function pwaNoPullToRefresh() {
    'use strict';
    if (document.getElementById('pwaNoPullToRefresh')) return;
    var st = document.createElement('style');
    st.id = 'pwaNoPullToRefresh';
    st.textContent = 'html,body{overscroll-behavior-y:contain;}';
    (document.head || document.documentElement).appendChild(st);
})();

/* =====================================================================
   PATCH RUNTIME (2026-10) : fluidite - classes a la place des :has().
   Mesure du 2026-10-09 (banc Playwright, 2B273, ordinateur) : depuis le
   theme "Something Found" (22-23/09), chaque recalcul de style coutait 2 a
   3,5 fois plus qu'en juillet, a cause des 31 selecteurs :has() de
   theme-found.css (body:has(...) oblige le navigateur a reexaminer la page
   a chaque insertion de tuile ou de marqueur). Les retirer ramenait le
   zoom et le deplacement au niveau de juillet. theme-found.css porte
   desormais des classes (meme specificite, rendu identique) que ce module
   pose sur <html> ou sur les elements concernes, UNIQUEMENT quand l'etat
   change :
     pwaHasLoader       #modernLoader present
     pwaSearchOpen / pwaSearchCollapsed   etat de #searchContainer
     pwaMdExp           #modernDetailPanel.detail-expanded
     pwaCdExp           #detailCustomModalContent.detail-expanded
     pwaCfLab / pwaCfNoLab   enfants div de #cfFilters avec / sans label direct
     pwaHasColor        .draw-field(-row) contenant un input couleur
   Les observateurs ne visent que ces elements (jamais le sous-arbre de la
   carte).
   ===================================================================== */
(function pwaHasClassesSync() {
    'use strict';
    if (window._pwaHasClassesSync) return;
    window._pwaHasClassesSync = true;
    var root = document.documentElement;
    var vus = (typeof WeakSet === 'function') ? new WeakSet() : null;

    function setCls(el, c, on) {
        if (el && el.classList.contains(c) !== !!on) el.classList.toggle(c, !!on);
    }
    function hasCls(id, c) {
        var el = document.getElementById(id);
        return !!(el && el.classList.contains(c));
    }
    function syncRoot() {
        var sc = document.getElementById('searchContainer');
        setCls(root, 'pwaHasLoader', !!document.getElementById('modernLoader'));
        setCls(root, 'pwaSearchOpen', !!sc && !sc.classList.contains('collapsed'));
        setCls(root, 'pwaSearchCollapsed', !!sc && sc.classList.contains('collapsed'));
        setCls(root, 'pwaMdExp', hasCls('modernDetailPanel', 'detail-expanded'));
        setCls(root, 'pwaCdExp', hasCls('detailCustomModalContent', 'detail-expanded'));
    }
    function syncPanel() {
        var cf = document.getElementById('cfFilters');
        if (cf) {
            for (var i = 0; i < cf.children.length; i++) {
                var d = cf.children[i];
                if (d.tagName !== 'DIV') continue;
                var lab = false;
                for (var j = 0; j < d.children.length; j++) {
                    if (d.children[j].tagName === 'LABEL') { lab = true; break; }
                }
                setCls(d, 'pwaCfLab', lab);
                setCls(d, 'pwaCfNoLab', !lab);
            }
        }
        var rows = document.querySelectorAll('.draw-field-row, .draw-field');
        for (var k = 0; k < rows.length; k++) {
            setCls(rows[k], 'pwaHasColor', !!rows[k].querySelector('input[type="color"]'));
        }
    }
    function surveiller(el, opts, fn) {
        if (!el || (vus && vus.has(el))) return;
        if (vus) vus.add(el);
        try { new MutationObserver(fn).observe(el, opts); } catch (e) {}
    }
    var attr = { attributes: true, attributeFilter: ['class'] };
    var panelPending = false;
    function panelSoon() {
        if (panelPending) return;
        panelPending = true;
        requestAnimationFrame(function () { panelPending = false; syncPanel(); attacher(); });
    }
    function attacher() {
        surveiller(document.getElementById('searchContainer'), attr, syncRoot);
        surveiller(document.getElementById('modernDetailPanel'), attr, syncRoot);
        surveiller(document.getElementById('detailCustomModalContent'), attr, syncRoot);
        surveiller(document.getElementById('searchContainer'), { childList: true, subtree: true }, panelSoon);
        surveiller(document.getElementById('drawTabNouveau'), { childList: true, subtree: true }, panelSoon);
    }
    function tout() { syncRoot(); syncPanel(); attacher(); }

    tout();
    /* #modernLoader et les fenetres sont des enfants directs de body : leur
       ajout ou retrait se voit sans observer le sous-arbre de la carte. */
    function bodyObs() {
        if (!document.body) return false;
        surveiller(document.body, { childList: true }, function () { syncRoot(); attacher(); });
        return true;
    }
    if (!bodyObs()) document.addEventListener('DOMContentLoaded', function () { bodyObs(); tout(); });
    document.addEventListener('DOMContentLoaded', tout);
    window.addEventListener('load', tout);
    /* Filet pendant le demarrage (elements crees tard, ou loader retire
       ailleurs que sous body) : quelques passes, puis plus rien. */
    var n = 0, iv = setInterval(function () { tout(); if (++n >= 20) clearInterval(iv); }, 1000);
})();

/* =====================================================================
   PATCH RUNTIME (2026-10) : pas de reponse perimee en dernier.
   Constat (carte Jules, 2026-10-09) : la carte charge d'abord les elements
   du projet cuit (Brando, 115 elements), puis l'admin bascule sur son
   projet (78) qui relance le chargement. Sans garde, la reponse arrivee
   la DERNIERE gagne : sur reseau lent, celle de Brando pouvait remplacer
   celle du projet 78 (en-tete 78, elements de Brando). Meme chose pour
   les corrections. Ici, chaque appel porte un numero : si un appel ancien
   se termine apres un plus recent, il a ecrase des donnees a jour, et on
   relance une fois le chargement (qui lit le projet courant).
   ===================================================================== */
(function pwaChargementsSansCourse() {
    'use strict';
    /* Drapeau interne, et non sur la fonction : une autre enveloppe posee
       par-dessus le masquerait, et on se poserait deux fois (deux compteurs,
       deux rechargements). */
    var fait = {};
    function garder(nom) {
        var o = window[nom];
        if (typeof o !== 'function' || fait[nom]) return;
        fait[nom] = true;
        var gen = 0, dernierFini = 0, relance = false;
        var w = function () {
            var g = ++gen;
            var r = o.apply(this, arguments);
            Promise.resolve(r).then(function () {
                if (g < dernierFini) {
                    if (relance) return;   // un rechargement correctif est deja parti
                    relance = true;
                    console.log('[PWA] ' + nom + ' : reponse perimee arrivee en dernier, rechargement');
                    var r2;
                    try { r2 = window[nom](); } catch (e) {}
                    Promise.resolve(r2).then(function () { relance = false; }, function () { relance = false; });
                } else {
                    dernierFini = g;
                }
            }, function () {});
            return r;
        };
        if (o._indexFiable) w._indexFiable = true;   // l'index fiable n'enveloppe qu'une fois
        window[nom] = w;
    }
    function tout() { garder('loadCustomFeatures'); garder('loadModifications'); }
    tout();
    document.addEventListener('DOMContentLoaded', tout);
})();

/* =====================================================================
   PATCH RUNTIME (2026-10) : categories par defaut reglees dans l'admin.
   Constat (carte Jules, 2026-10-09) : l'admin enregistre la valeur brute
   de la base ("nouvelle_parcelle"), alors que la carte affiche et compare
   le libelle ("Nouvelle Parcelle") -> "Calque introuvable", reglage
   ignore, et le masquage fige a la generation (hiddenCategories) gagne.
   De plus, le reglage admin n'etait reapplique que pendant 60 s ou apres
   un changement de projet : enregistrer, modifier ou rafraichir les
   elements rendait la main au reglage fige.
   Correctif sans regeneration :
   - les cles brutes sont traduites EN PLACE (meme objet que celui que
     garde l'observateur de la carte) avant applyDefaultLayerState ;
   - apres chaque loadCustomFeatures, les categories reglees dans l'admin
     sont remises a leur etat, sauf celles que l'utilisatrice a cochees ou
     decochees a la main pendant la session.
   "auto" dans l'admin = pas de cle = reglage de generation, inchange.
   ===================================================================== */
(function pwaCategoriesAdminFix() {
    'use strict';
    if (window._pwaCatAdminFix) return;
    window._pwaCatAdminFix = true;
    /* Meme table que categorie() (index fiable, plus haut) et que la carte. */
    var LIBELLES = { nouvelle_parcelle: 'Nouvelle Parcelle', point_remarquable: 'Point remarquable' };

    function traduire(obj) {
        if (!obj || typeof obj !== 'object') return obj;
        Object.keys(obj).forEach(function (k) {
            var t = LIBELLES[k];
            if (!t) return;
            if (!(t in obj)) obj[t] = obj[k];   // un libelle deja regle l'emporte
            delete obj[k];
        });
        return obj;
    }

    /* Choix manuels de la session : la case d'une categorie, ou la case
       maitresse du groupe (qui coche/decoche toutes les categories). */
    /* Signal : le CLIC de confiance (doigt, souris, clavier), et non le
       change : un case.click() de la carte (applyDefaultLayerState) emet un
       change marque isTrusted par Chrome, ce qui faisait passer le geste de
       la carte pour un choix de l'utilisatrice (2026-10-09). */
    var touchees = {}, toutesTouchees = false;
    document.addEventListener('click', function (e) {
        if (!e.isTrusted || !e.target || !e.target.closest) return;
        var t = e.target.closest('label, input');
        if (!t) return;
        var inp = t.tagName === 'INPUT' ? t : (t.control || t.querySelector('input'));
        if (!inp || !inp.getAttribute) return;
        if (inp.id === 'sgCustomMaster') { toutesTouchees = true; return; }
        var c = inp.getAttribute('data-custom-cat');
        if (c) touchees[c] = true;
    }, true);

    function reappliquer() {
        var st = window._lastDefaultLayers, vis = window._customCategoryVisible;
        if (!st || !vis || toutesTouchees || typeof window.toggleCustomCategory !== 'function') return;
        traduire(st);
        var change = false;
        Object.keys(st).forEach(function (cat) {
            if (!(cat in vis) || touchees[cat]) return;   // pas une categorie, ou choix manuel
            var v = !!st[cat];
            if (vis[cat] !== v) {
                try { window.toggleCustomCategory(cat, v); change = true; } catch (e) {}
            }
        });
        if (change && typeof window.rebuildModernLayerUI === 'function') {
            try { window.rebuildModernLayerUI(); } catch (e) {}
        }
    }

    /* La carte redefinit window.toggleCustomCategory a chaque chargement des
       elements, puis s'en sert pour remasquer hiddenCategories. Un minuteur
       apres le chargement ne suffit pas (deux chargements croises : le
       dernier masquage arrivait apres la reapplication). On intercepte donc
       la fonction elle-meme : un changement de la CARTE qui contredit l'admin
       sur une categorie non touchee a la main relance reappliquer(). Les
       clics de l'utilisatrice sont marques avant (ecouteur en capture). */
    var prochaine = null;
    function bientot() {
        if (prochaine) return;
        prochaine = setTimeout(function () { prochaine = null; reappliquer(); }, 30);
    }
    function surveiller(f) {
        if (typeof f !== 'function' || f._pwaCat) return f;
        var w = function (cat, visible) {
            var r = f.apply(this, arguments);
            var st = window._lastDefaultLayers;
            if (st && !toutesTouchees && !touchees[cat] && (cat in st) && !!st[cat] !== !!visible) bientot();
            return r;
        };
        w._pwaCat = true;
        return w;
    }
    try {
        var courant = surveiller(window.toggleCustomCategory);
        Object.defineProperty(window, 'toggleCustomCategory', {
            configurable: true,
            get: function () { return courant; },
            set: function (f) { courant = surveiller(f); }
        });
    } catch (e) {}

    var applyFait = false, loadFait = false;
    function envelopper() {
        var a = window.applyDefaultLayerState;
        if (!applyFait && typeof a === 'function') {
            applyFait = true;
            window.applyDefaultLayerState = function (layersState) {
                traduire(layersState);
                /* L'observateur de la carte rappelle cette fonction pendant
                   60 s a chaque reconstruction du panneau : sans filtre, il
                   recochait une categorie decochee a la main. */
                var etat = layersState;
                if (layersState && typeof layersState === 'object' && (toutesTouchees || Object.keys(touchees).length)) {
                    etat = {};
                    Object.keys(layersState).forEach(function (k) {
                        var cat = k in touchees || toutesTouchees;
                        if (!(cat && window._customCategoryVisible && (k in window._customCategoryVisible))) etat[k] = layersState[k];
                    });
                }
                var r = a.call(this, etat);
                setTimeout(reappliquer, 50);
                return r;
            };
        }
        var l = window.loadCustomFeatures;
        if (!loadFait && typeof l === 'function') {
            loadFait = true;
            window.loadCustomFeatures = function () {
                var r = l.apply(this, arguments);
                /* la carte remasque hiddenCategories puis reconstruit le
                   panneau a +300 ms ; l'index fiable repasse a +600 ms */
                Promise.resolve(r).then(function () {
                    setTimeout(reappliquer, 700);
                    setTimeout(reappliquer, 1500);
                }, function () {});
                return r;
            };
            /* l'index fiable n'enveloppe qu'une fois (drapeau sur la fonction) */
            if (l._indexFiable) window.loadCustomFeatures._indexFiable = true;
        }
    }
    envelopper();
    document.addEventListener('DOMContentLoaded', envelopper);
    window.addEventListener('load', envelopper);
})();

/* =====================================================================
   PATCH RUNTIME (2026-10) : couches de toponymes construites a la demande.
   Constat (carte Jules, 2026-10-13) : au demarrage, initMapFromSearchData
   (rendu "OptDemo") construisait TOUS les polygones et marqueurs des
   toponymes, deux fois (couche "Tous" + couche de chaque commune), soit
   7 576 polygones, 7 576 marqueurs et autant d'infobulles pour 3 788
   toponymes - meme quand ces couches sont masquees par defaut
   (_defaultLayerVisibility.polygons/clusters = false). Sur un telephone
   modeste, c'etait le principal poste du chargement.
   Correctif sans regeneration : on laisse la carte creer ses couches VIDES
   (meme noms dans le controle des calques, memes window._demoPolygonLayers,
   _demoClusterGroup, _demoCommuneGroups), puis chaque couche se remplit a
   son PREMIER affichage. Le reste de la carte ne fait qu'afficher ou
   masquer ces couches (hasLayer/addLayer/removeLayer), sans lire leur
   contenu. Une couche visible d'office est remplie tout de suite.
   ===================================================================== */
(function pwaToponymesParesseux() {
    'use strict';
    var orig = window.initMapFromSearchData;
    if (typeof orig !== 'function' || orig._pwaParesseux) return;
    if (window._demoPolygonLayers) return;   // rendu deja fait : trop tard, on ne touche a rien

    function remplirPolys(groupe, items) {
        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            if (!it.polygon || !it.polygon.length) continue;
            try { groupe.addLayer(window._createPoly(it)); } catch (e) {}
        }
    }
    function marqueurs(items) {
        var out = [];
        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            if (!it.polygon || !it.polygon.length) continue;
            try { out.push(window._createMarker(it)); } catch (e) {}
        }
        return out;
    }
    function remplirCluster(cluster, items) {
        var m = marqueurs(items);
        try { cluster.addLayers ? cluster.addLayers(m) : m.forEach(function (x) { cluster.addLayer(x); }); } catch (e) {}
    }
    /* Remplit `groupe` a son premier ajout a la carte (ou tout de suite s'il
       y est deja). */
    function aLaDemande(groupe, remplir) {
        if (!groupe || groupe._pwaRempli) return;
        var faire = function () {
            if (groupe._pwaRempli) return;
            groupe._pwaRempli = true;
            groupe.off('add', faire);
            remplir();
        };
        if (groupe._map) faire(); else groupe.on('add', faire);
    }

    var paresseux = function () {
        var vrai = window.searchData;
        if (!vrai || !vrai.length || typeof L === 'undefined') return orig.apply(this, arguments);
        /* Meme toponymes, sans geometrie : la carte cree ses couches (une par
           commune, "Tous", "Clusters") vides, avec ses propres reglages. */
        var vides = vrai.map(function (it) {
            var c = {}; for (var k in it) c[k] = it[k];
            c.polygon = null; return c;
        });
        var r;
        try { window.searchData = vides; r = orig.apply(this, arguments); }
        finally { window.searchData = vrai; }

        var parCommune = {};
        for (var i = 0; i < vrai.length; i++) {
            var cn = vrai[i].commune || 'Autre';
            (parCommune[cn] = parCommune[cn] || []).push(vrai[i]);
        }
        aLaDemande(window._demoPolygonLayers, function () { remplirPolys(window._demoPolygonLayers, vrai); });
        aLaDemande(window._demoClusterGroup, function () { remplirCluster(window._demoClusterGroup, vrai); });
        var cg = window._demoCommuneGroups || {};
        Object.keys(cg).forEach(function (cn) {
            var g = cg[cn], items = parCommune[cn] || [];
            aLaDemande(g, function () {
                var cluster = null;
                g.eachLayer(function (l) { if (!cluster && L.MarkerClusterGroup && l instanceof L.MarkerClusterGroup) cluster = l; });
                remplirPolys(g, items);
                if (cluster) remplirCluster(cluster, items);
            });
        });
        console.log('[PWA] Toponymes construits a la demande (' + vrai.length + ' toponymes, ' + Object.keys(cg).length + ' communes)');
        return r;
    };
    paresseux._pwaParesseux = true;
    window.initMapFromSearchData = paresseux;
})();

/* =====================================================================
   PATCH RUNTIME (2026-10) : application installee en plein ecran d'office.
   Sur smartphone, le script cuit autoFullscreenMobile demande le plein
   ecran au PREMIER APPUI (les navigateurs exigent un geste) : l'ecran
   "sautait" juste apres le chargement, au moment ou l'on voulait deplacer
   la carte. Decision de l'utilisatrice (2026-10-13) : l'application
   installee demarre directement en plein ecran ; l'onglet du navigateur
   garde le plein ecran au premier appui.
   1. Le manifeste (fabrique a la volee par la carte et par pwa-ui.js)
      passe en display "fullscreen" (repli "standalone"). Une application
      deja installee ne relit pas ce reglage : effet a la reinstallation.
   2. Quand l'application tourne deja en plein ecran (display-mode
      fullscreen), la demande automatique du premier appui est ignoree ; le
      bouton plein ecran de la carte reste actif. Une application installee
      avant ce changement (standalone) garde le comportement d'avant.
   ===================================================================== */
(function pwaPleinEcranAppli() {
    'use strict';
    if (window._pwaPleinEcranAppli) return;
    window._pwaPleinEcranAppli = true;

    function retoucherManifeste() {
        var l = document.querySelector('link[rel="manifest"]');
        if (!l || l._pwaPE) return;
        fetch(l.href).then(function (r) { return r.json(); }).then(function (m) {
            if (!m || m.display === 'fullscreen') { l._pwaPE = true; return; }
            m.display = 'fullscreen';
            m.display_override = ['fullscreen', 'standalone'];
            var url = URL.createObjectURL(new Blob([JSON.stringify(m)], { type: 'application/manifest+json' }));
            document.querySelectorAll('link[rel="manifest"]').forEach(function (x) {
                try { x.parentNode.removeChild(x); } catch (e) {}
            });
            var n = document.createElement('link');
            n.rel = 'manifest';
            n.href = url;
            n._pwaPE = true;
            document.head.appendChild(n);
        }).catch(function () {});
    }
    retoucherManifeste();
    document.addEventListener('DOMContentLoaded', retoucherManifeste);

    var enPleinEcran = false;
    try { enPleinEcran = !!(window.matchMedia && window.matchMedia('(display-mode: fullscreen)').matches); } catch (e) {}
    if (!enPleinEcran) return;

    /* Seul un appui sur le bouton plein ecran de la carte peut encore
       demander le plein ecran (API Fullscreen). */
    var SEL = '.leaflet-control-fullscreen, .leaflet-control-zoom-fullscreen, .leaflet-control-fullscreen-button';
    var dernierBouton = 0;
    document.addEventListener('pointerdown', function (e) {
        if (e.target && e.target.closest && e.target.closest(SEL)) dernierBouton = Date.now();
    }, true);
    var el = document.documentElement;
    ['requestFullscreen', 'webkitRequestFullscreen'].forEach(function (k) {
        var o = el[k];
        if (typeof o !== 'function') return;
        el[k] = function () {
            if (Date.now() - dernierBouton < 1500) return o.apply(this, arguments);
            return Promise.resolve();
        };
    });
})();

// =====================================================================
// pwaSobreUi - habillage sobre du panneau (theme clair uniquement).
// Demande du 2026-12-04 : retirer les details "typés" - liserés de
// couleur, pastilles et carrés de couleur, voyant vert, boutons ronds,
// cartes arrondies, icones de factures melangees, etiquettes en capitales.
// Choix de Claire (planches du 4 decembre) : onglets en icones au trait,
// couleur portee par le symbole de la carte devant la categorie, en-tete
// des modifications sur deux rangs, boutons ronds et boutons de commune
// laisses d'origine, champs et listes deroulantes encadres, icones au trait.
// Aucune fonction retiree : seuls l'habillage et les glyphes changent.
// Se desactive seul sur un panneau sombre (ancien theme).
// =====================================================================
(function pwaSobreUi() {
    if (window._pwaSobreUi) return;
    window._pwaSobreUi = true;

    // Couleurs : celles du theme de la carte, pas de teinte ajoutee.
    // encre #262330 (--ink), brun des etiquettes #6a4638 (--ink2), accent #a3623a, filets #e0e4e3 (--bd2).
    var INK = '#262330', MUT = '#6a4638', HAIR = '#e0e4e3', BORD = '#aeb4b2', ACC = '#a3623a';
    // id triple : passer devant les regles du theme, qui empilent deja plusieurs id
    var R = 'html.pwaSobre body #searchContainer#searchContainer#searchContainer ';
    var R4 = 'html.pwaSobre body #searchContainer#searchContainer#searchContainer#searchContainer ';
    var SC4 = 'html.pwaSobre body #searchContainer#searchContainer#searchContainer#searchContainer';

    var css = [
    // --- onglets principaux : texte, onglet actif souligne, compteur sans bulle
    R + '#panelTabs{overflow-x:auto!important;scrollbar-width:none!important;flex:1 1 auto!important;min-width:0!important;gap:0!important;align-items:stretch!important;}',
    R + '#panelTabs::-webkit-scrollbar{display:none!important;}',
    R + '#panelTabs .panel-tab,' + R + '#drawPanelTabs .draw-tab{display:inline-flex!important;flex-direction:row!important;align-items:center!important;flex:0 0 auto!important;width:auto!important;min-width:0!important;height:44px!important;padding:0 8px!important;margin:0!important;gap:0!important;background:none!important;border:0!important;border-radius:0!important;box-shadow:none!important;color:' + MUT + '!important;font:500 13px/1 var(--sans,Segoe UI,sans-serif)!important;white-space:nowrap!important;text-transform:none!important;letter-spacing:0!important;transform:none!important;position:relative!important;}',
    R + '#panelTabs .panel-tab::before,' + R + '#panelTabs .panel-tab::after,' + R + '#drawPanelTabs .draw-tab::before,' + R + '#drawPanelTabs .draw-tab::after{display:none!important;}',
    R + '#panelTabs .panel-tab.active,' + R + '#drawPanelTabs .draw-tab.active{color:' + INK + '!important;font-weight:600!important;}',
    // sous-onglets de l'onglet Elements (Nouveau / Liste) ; ceux du Lexique restent d'origine :
    // gelules grises, l'ouverte en fonce, comme les boutons de commune
    R + '#drawPanelTabs{display:flex!important;background:none!important;border:0!important;border-radius:0!important;box-shadow:none!important;padding:10px 14px 4px!important;gap:8px!important;}',
    R + '#drawPanelTabs .draw-tab{display:inline-flex!important;align-items:center!important;flex:0 0 auto!important;width:auto!important;height:32px!important;padding:0 14px!important;margin:0!important;border:0!important;border-radius:999px!important;background:#eceeec!important;color:' + INK + '!important;font:400 13px/1 var(--sans,Segoe UI,sans-serif)!important;text-transform:none!important;letter-spacing:0!important;box-shadow:none!important;}',
    R + '#drawPanelTabs .draw-tab.active{background:#3a3646!important;color:#fff!important;font-weight:400!important;}',
    R + '#drawPanelTabs .draw-tab.active .tab-badge{color:#fff!important;}',
    // onglet principal ouvert : une petite encoche sous l'icone, qui pointe vers le contenu
    R + '#panelTabs .panel-tab.active{box-shadow:none!important;overflow:visible!important;}',
    R + '#panelHeader{border-bottom:1px solid #9a948a!important;}',
    R + '#panelTabs .panel-tab.active::after{display:block!important;content:""!important;position:absolute!important;left:50%!important;bottom:-1px!important;width:9px!important;height:9px!important;margin-left:-5px!important;background:#fbfbfa!important;border-left:1px solid #9a948a!important;border-top:1px solid #9a948a!important;border-right:0!important;border-bottom:0!important;transform:translateY(50%) rotate(45deg)!important;}',
    R + '#drawPanelTabs .tab-icon,' + R + '#panelTabs .tab-label{display:none!important;}',
    R + '#panelTabs .tab-icon{display:inline-flex!important;align-items:center!important;font-size:0!important;line-height:0!important;color:inherit!important;}',
    R + '#panelTabs .tab-icon svg{width:21px!important;height:21px!important;stroke:currentColor!important;fill:none!important;stroke-width:1.7!important;stroke-linecap:round!important;stroke-linejoin:round!important;}',
    R + '#panelTabs .panel-tab{padding:0 8px!important;flex:1 1 auto!important;justify-content:center!important;}',
    R + '#panelTabs{overflow:hidden!important;}',
    R + '#panelTabs .tab-badge{margin-left:3px!important;}',
    R + '#panelHeaderActions button{padding:0 8px!important;min-width:0!important;}',
    R + '#drawPanelTabs .tab-label{display:inline!important;font:inherit!important;color:inherit!important;}',
    R + '.tab-badge{position:static!important;display:none!important;background:none!important;color:' + MUT + '!important;font:400 12px/1 var(--sans,Segoe UI,sans-serif)!important;padding:0!important;margin:0 0 0 5px!important;min-width:0!important;height:auto!important;border:0!important;border-radius:0!important;box-shadow:none!important;transform:none!important;}',
    R + '.tab-badge.visible{display:inline!important;}',
    R + '#panelHeaderActions{box-shadow:none!important;background:none!important;}',
    R + '#panelHeaderActions button{background:none!important;border:0!important;border-radius:0!important;box-shadow:none!important;color:' + MUT + '!important;}',

    // --- aucun arrondi marque, aucune ombre, aucun halo sur les commandes
    R + 'button:not(.lex-tab){border-radius:2px!important;box-shadow:none!important;}',
    R + 'input,' + R + 'select,' + R + 'textarea{box-shadow:none!important;}',

    // --- en-tete de l'onglet Modifications : une ligne, plus de voyant
    R + '#connectionStatus{display:none!important;}',
    R + '#modifHeader{background:none!important;border:0!important;border-radius:0!important;box-shadow:none!important;padding:0!important;margin:0!important;min-height:0!important;}',
    R + '#tabModifs.pwaSobreStats{position:relative!important;}',
    R + '#tabModifs.pwaSobreStats #modifStatus{display:none!important;}',
    R + '#tabModifs.pwaSobreStats #btnRefresh{position:absolute!important;top:2px!important;right:14px!important;}',
    R + '#tabModifs.pwaSobreStats #modifsStatsLite .stats-line{justify-content:flex-start!important;text-align:left!important;padding-right:52px!important;min-height:36px!important;align-items:center!important;}',
    R + '#tabModifs.pwaSobreStats #modifsStatsLite .stats-line span:first-child{font:600 13px/1.3 var(--sans,Segoe UI,sans-serif)!important;color:' + INK + '!important;}',
    R + '#modifiedCount{font:600 13px/1.3 var(--sans,Segoe UI,sans-serif)!important;color:' + INK + '!important;}',
    // les boutons ronds d'origine (actualiser) gardent leur forme
    R + '#btnRefresh,' + R + '.btn-refresh-icon{border-radius:50%!important;}',

    // --- barres de formulaire : plus de fonds colores, etiquettes en minuscules, champs soulignes
    R + '#projetSelectBar,' + R + '#modifSearchBar,' + R + '#modifCommuneBar,' + R + '#selectionSearchBar,' + R + '#cfFilters,' + R + '#cfFilters>div,' + R + '#savedSelectionsBar,' + R + '#customFeaturesToolbar,' + R + '#selectionToolbar{background:none!important;border-top:0!important;border-left:0!important;border-right:0!important;border-bottom:1px solid ' + HAIR + '!important;border-radius:0!important;box-shadow:none!important;}',
    R + 'label{text-transform:none!important;letter-spacing:0!important;font-weight:400!important;color:' + MUT + '!important;}',
    // cases et listes deroulantes bien visibles : cadre, fond blanc ; on ne touche qu'a la
    // couleur de fond, pour garder la fleche que le theme dessine dans les listes
    R + 'select,' + R + 'input[type="text"],' + R + 'input[type="search"],' + R + 'input:not([type]),' + R + 'textarea{background-color:#fff!important;border:1px solid ' + BORD + '!important;border-radius:4px!important;outline:none!important;color:' + INK + '!important;}',
    R + 'select:focus,' + R + 'input:focus,' + R + 'textarea:focus{border-color:' + ACC + '!important;}',
    // toutes les listes deroulantes portent la meme fleche, bien visible
    R + 'select{-webkit-appearance:none!important;appearance:none!important;background-image:url(\"data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%232b2622%27 stroke-width=%272.2%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27%3E%3Cpath d=%27M6 9l6 6 6-6%27/%3E%3C/svg%3E\")!important;background-repeat:no-repeat!important;background-position:right 8px center!important;background-size:15px 15px!important;padding-right:30px!important;}',
    R + '#exportSection #modifCommuneSelect{padding-left:6px!important;padding-right:24px!important;background-position:right 5px center!important;}',
    R + '#exportSection #modifSearchInput{padding-left:6px!important;padding-right:4px!important;}',
    R + '#exportSection #modifCommuneBar{gap:4px!important;}',
    R + '#exportSection select,' + R + '#exportSection input[type="text"],' + R + '#selectionSearchBar input,' + R + '#cfFilters input{padding:7px 8px!important;}',

    // --- onglet Modifications : deux rangs au lieu de quatre (projet seul, puis
    // recherche et commune cote a cote) pour laisser la place a la liste
    R + '#exportSection #modifSearchInput{flex:1 1 0!important;width:0!important;min-width:0!important;}',
    R + '#exportSection #modifSearchBar button{flex:0 0 auto!important;}',
    R + '#exportSection #modifCommuneSelect{flex:1 1 0!important;width:0!important;min-width:0!important;}',
    R + '#exportSection #projetSelectBar label,' + R + '#exportSection #modifCommuneBar label{display:none!important;}',

    // --- petits boutons d'action : un seul gabarit, trait fin, sans couleur
    R + '.filter-btn,' + R + '.quick-btn,' + R + '.sel-btn,' + R + '.btn-cf-action,' + R + '.multi-btn,' + R + '#modifSearchBar button,' + R + '#selectionSearchBar button,' + R + '#cfFilters button,' + R + '.btn-photo-upload{background:none!important;color:' + INK + '!important;border:1px solid ' + BORD + '!important;border-radius:2px!important;box-shadow:none!important;font-weight:400!important;}',
    R + '#modifSearchBar button,' + R + '#selectionSearchBar button{border:0!important;color:' + MUT + '!important;}',
    R + '.btn-export-full,' + R + '.btn-modif-action,' + R + '.diffuser-btn,' + R + '.btn-draw-action.secondary{background:none!important;color:' + INK + '!important;border:1px solid ' + BORD + '!important;border-radius:2px!important;box-shadow:none!important;font-weight:500!important;}',
    R + '.btn-projet,' + R + '.btn-draw-action.primary,' + R + '#btnCopyToProject{border-radius:2px!important;box-shadow:none!important;}',

    // --- onglet Selection : boutons en toutes lettres (libelles poses par le script)
    R + '.quick-btn,' + R + '.sel-btn{width:auto!important;height:auto!important;min-width:0!important;padding:7px 5px!important;font:400 12px/1.2 var(--sans,Segoe UI,sans-serif)!important;white-space:nowrap!important;}',
    R + '#selectionQuickActions .quick-btn{flex:1 1 auto!important;}',
    // ordre de l'onglet : actions, selections sauvegardees, recherche, puis le compteur juste au-dessus de la liste
    R + '#tabSelection>#selectionToolbar{order:1!important;}',
    // Recherche : le champ part du bord du bloc, pour que l'etiquette de commune tienne dedans
    R + '#searchInputWrapper{padding-left:0!important;padding-right:0!important;}',
    R + '#searchInputWrapper #searchInput{margin-left:0!important;margin-right:0!important;width:100%!important;box-sizing:border-box!important;}',
    // sans etiquette de commune, le texte garde une marge ; avec, la carte fixe elle-meme le retrait
    R + '#communeFilterBadge[style*="display:none"]~#searchInput,' + R + '#communeFilterBadge[style*="display: none"]~#searchInput{padding-left:12px!important;}',
    R + '#tabSelection>#multiSelectBar{order:2!important;}',
    R + '#tabSelection>#savedSelectionsBar{order:3!important;}',
    R + '#tabSelection>#selectionSearchBar{order:4!important;}',
    R + '#tabSelection>#selectionStatsLite{order:5!important;text-align:left!important;justify-content:flex-start!important;padding:10px 0 4px!important;margin:0!important;border-bottom:1px solid ' + BORD + '!important;}',
    R + '#tabSelection>#selectionList{order:6!important;}',
    R + '#tabSelection>#isolateIndicator{order:7!important;}',
    R + '#tabSelection>#selectionExport{order:8!important;display:flex!important;flex-wrap:wrap!important;gap:6px!important;padding:10px 0 8px!important;margin:0!important;box-shadow:none!important;}',
    '@media (max-width:768px){' + R + '#tabSelection>#selectionExport{position:static!important;background:none!important;border-top:0!important;}}',
    // panneau etroit de l'ordinateur : les quatre exports sur deux rangs, pour que les libelles tiennent
    '@media (min-width:769px){' + R4 + '#selectionExport .btn-export-full{flex:1 1 40%!important;}}',
    R + '#selectionExport .export-row{display:contents!important;}',
    R + '#selectionExport .btn-export-full{flex:1 1 20%!important;min-width:0!important;height:36px!important;padding:0 4px!important;margin:0!important;font-size:12px!important;white-space:nowrap!important;}',
    R + '#selectionExport #btnCopyToProject{flex:1 1 100%!important;}',
    // multi-selection de la liste des elements : une simple ligne, boutons au gabarit commun
    R + '#cfMultiSelectBar{background:none!important;border:0!important;border-bottom:1px solid ' + HAIR + '!important;border-radius:0!important;box-shadow:none!important;margin:0!important;padding:8px 0!important;align-items:center!important;justify-content:space-between!important;}',
    R + '#cfMultiSelectBar .cf-multi-actions{display:flex!important;align-items:center!important;gap:6px!important;border:0!important;}',
    R + '#cfMultiSelectBar .cf-multi-btn,' + R + '#cfMultiSelectBar input[type="color"]{height:32px!important;box-sizing:border-box!important;margin:0!important;background:none!important;border:1px solid ' + BORD + '!important;border-radius:2px!important;color:' + INK + '!important;font:400 12px/1 var(--sans,Segoe UI,sans-serif)!important;}',
    R + '#cfMultiSelectBar .cf-multi-btn{padding:0 10px!important;}',
    R + '#cfMultiSelectBar .cf-multi-btn span{color:inherit!important;font:inherit!important;background:none!important;}',
    R + '#cfMultiSelectBar input[type="color"]{width:32px!important;padding:3px!important;background:#fff!important;}',
    // plus de rouge sur "Suppr." : meme couleur que les autres boutons, dans les deux barres de multi-selection
    R + '#cfMultiSelectBar .cf-multi-btn.delete{color:' + INK + '!important;}',
    R + '#multiSelectBar{background:none!important;border:0!important;border-bottom:1px solid ' + HAIR + '!important;border-radius:0!important;box-shadow:none!important;margin:0!important;padding:8px 0!important;align-items:center!important;justify-content:space-between!important;}',
    R + '#multiSelectBar .multi-btn{color:' + INK + '!important;}',
    R + '#multiSelectBar .multi-btn span{background:none!important;color:inherit!important;border:0!important;border-radius:0!important;padding:0!important;margin:0 0 0 6px!important;min-width:0!important;display:inline!important;font:400 12px/1 var(--sans,Segoe UI,sans-serif)!important;}',
    R + '#selectionToolbar,' + R + '#savedSelectionsBar{flex-wrap:wrap!important;gap:8px!important;}',
    R + '#selectionQuickActions{flex:1 1 100%!important;width:100%!important;flex-wrap:wrap!important;gap:4px!important;justify-content:flex-start!important;margin:0!important;}',
    // le compteur est deja ecrit sur la ligne au-dessus : la place va aux boutons
    R + '#selectionStatsLite~#selectionToolbar #selectionInfo{display:none!important;}',
    R + '#savedSelectionsBar select{flex:1 1 55%!important;min-width:0!important;}',

    // --- onglet Elements, barre de la liste : memes hauteurs, memes ecarts, alignes sur une ligne
    R + '#customFeaturesToolbar{display:flex!important;align-items:center!important;justify-content:space-between!important;gap:10px!important;padding:10px 0!important;}',
    R + '#customFeaturesToolbar>div{display:flex!important;align-items:center!important;gap:6px!important;margin:0!important;}',
    R + '#customFeaturesToolbar select,' + R + '#customFeaturesToolbar button{height:32px!important;min-height:0!important;box-sizing:border-box!important;margin:0!important;line-height:1!important;font-size:12px!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;}',
    R + '#customFeaturesToolbar select{padding:0 28px 0 8px!important;}',
    R + '#customFeaturesToolbar .btn-cf-action{min-width:32px!important;padding:0 8px!important;}',
    R + '#customFeaturesToolbar .btn-refresh-icon{width:32px!important;min-width:32px!important;padding:0!important;}',
    R + '#customFeaturesToolbar{flex-wrap:wrap!important;row-gap:6px!important;}',
    R + '#cfFilters>div{align-items:center!important;gap:6px!important;}',
    '@media (min-width:769px){' + R4 + '#cfFilters .pwaCfLab{grid-template-columns:54px minmax(0,1fr) 124px!important;}' + R4 + '#cfFilters .pwaCfLab>label{flex:0 0 54px!important;}' + R4 + '#cfFilters .pwaCfLab>div{flex:0 0 124px!important;width:124px!important;gap:3px!important;}' + R4 + '#cfFilters .pwaCfLab button,' + R4 + '#cfFilters .pwaCfLab input[type="color"],' + R4 + '#cfFilters .pwaCfLab>div>div{width:28px!important;min-width:28px!important;height:28px!important;}' + R4 + '#cfFilters .pwaCfLab>select{padding:0 22px 0 6px!important;background-position:right 4px center!important;}}',
    R + '#cfFilters input,' + R + '#cfFilters button{height:34px!important;box-sizing:border-box!important;margin:0!important;}',
    R + '#cfFilters button{min-width:34px!important;padding:0 9px!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;}',

    // --- filtres de la liste des elements (Categorie, Couleur, Commune, Periode) : trois colonnes
    // fixes - etiquette, liste, boutons - pour que les lignes s'alignent entre elles ; boutons et
    // pastille de couleur au meme gabarit. On ne touche pas a display : la carte masque des lignes.
    R + '#cfFilters .pwaCfLab{padding:6px 0!important;gap:8px!important;align-items:center!important;border-top:0!important;grid-template-columns:62px minmax(0,1fr) 140px!important;}',
    R + '#cfFilters .pwaCfLab>label{flex:0 0 62px!important;min-width:0!important;font-size:11px!important;}',
    R + '#cfFilters .pwaCfLab>select{flex:1 1 0!important;width:100%!important;min-width:0!important;max-width:none!important;height:34px!important;box-sizing:border-box!important;padding:0 28px 0 8px!important;}',
    R + '#cfFilters .pwaCfLab>div{flex:0 0 140px!important;width:140px!important;margin:0!important;justify-self:start!important;display:flex!important;align-items:center!important;justify-content:flex-start!important;gap:4px!important;}',
    // le bouton + (ajouter a la selection) en premier sur chaque ligne : il forme une colonne
    R + '#cfFilters .pwaCfLab .filter-btn-add{order:-1!important;background:none!important;}',
    R + '#cfFilters .pwaCfLab button,' + R + '#cfFilters .pwaCfLab input[type="color"],' + R + '#cfFilters .pwaCfLab>div>div{width:32px!important;min-width:32px!important;height:32px!important;box-sizing:border-box!important;margin:0!important;padding:0!important;border:1px solid ' + BORD + '!important;border-radius:2px!important;}',
    R + '#cfFilters .pwaCfLab input[type="color"]{padding:3px!important;background:#fff!important;}',

    // --- listes : ni liseré, ni carré de couleur, ni carte arrondie ; une ligne, un filet
    // (le liseré est pose en style inline !important par la carte : on le rogne)
    R + '.correction-item,' + R + '.custom-feature-item,' + R + '.cf-item,' + R + '.selection-item{background:none!important;border-top:0!important;border-right:0!important;border-bottom:1px solid ' + HAIR + '!important;border-radius:0!important;box-shadow:none!important;margin:0 0 0 -3px!important;padding:10px 0 10px 3px!important;clip-path:inset(0 0 0 3px)!important;align-items:center!important;}',
    R + '.cf-color{display:none!important;}',
    R + '.correction-item-content div[style*="font-weight:bold"],' + R + '.cf-name,' + R + '.selection-item .item-name{color:' + INK + '!important;font-weight:600!important;}',
    R + '.correction-item-content div:not([style*="font-weight:bold"]),' + R + '.cf-category{color:' + MUT + '!important;}',
    R + '.cf-photo-indicator{background:none!important;border:0!important;border-radius:0!important;padding:0!important;color:' + MUT + '!important;}',
    R + '.correction-item>button,' + R + '.correction-item>span[onclick],' + R + '.cf-btn{background:none!important;color:#5b534b!important;border:0!important;border-radius:0!important;box-shadow:none!important;padding:6px!important;margin:0 0 0 4px!important;font-size:0!important;line-height:0!important;opacity:1!important;display:inline-flex!important;align-items:center!important;}',
    R + '#correctionsList>div:not(.correction-item):not(#emptyCorrections){text-align:left!important;color:' + MUT + '!important;font:400 11px/1.3 var(--sans,Segoe UI,sans-serif)!important;margin:0!important;padding:10px 0 4px!important;border-top:0!important;border-bottom:1px solid ' + BORD + '!important;background:none!important;}',

    // --- onglet Elements : etat et formulaire
    R + '#drawStatus{background:none!important;border:0!important;border-radius:0!important;box-shadow:none!important;text-align:left!important;padding:10px 0 2px!important;color:' + MUT + '!important;font:400 12px/1.3 var(--sans,Segoe UI,sans-serif)!important;}',
    R + '#customFeaturesInfo,' + R + '#selectionInfo{color:' + INK + '!important;font:600 13px/1.3 var(--sans,Segoe UI,sans-serif)!important;}',
    R + '#customFeaturesInfo span,' + R + '#selectionInfo span{color:inherit!important;font:inherit!important;}',

    // --- onglet Projet : plus de bloc a liseré
    R + '.projet-current{background:none!important;border:0!important;border-radius:0!important;box-shadow:none!important;padding:2px 0 8px!important;}',
    // nom du projet lisible d'un coup d'oeil ; l'identifiant en retrait, les compteurs sur deux lignes nettes
    // une seule ligne : le nom, l'identifiant en petit, les chiffres a droite ; le titre "Projet actuel" est masque
    R + '.projet-current{display:flex!important;align-items:baseline!important;flex-wrap:wrap!important;gap:4px 8px!important;padding:2px 0 12px!important;margin-top:0!important;}',
    R + '.projet-section:has(#projetActuelInfo)>.projet-section-title{display:none!important;}',
    R + '.projet-current #projetActuelNom{display:inline!important;color:' + INK + '!important;font:600 16px/1.3 var(--sans,Segoe UI,sans-serif)!important;}',
    R + '.projet-current #projetActuelNom small.pwaSobreId{font-size:0!important;margin-left:6px!important;white-space:nowrap!important;}',
    R + '.projet-current #projetActuelNom small.pwaSobreId::after{content:attr(data-court);font:400 12px/1.3 var(--sans,Segoe UI,sans-serif);color:#8a7f76;}',
    R + '.projet-current span.pwaSobreNb{display:inline!important;margin:0 0 0 auto!important;white-space:nowrap!important;font:400 12px/1.3 var(--sans,Segoe UI,sans-serif)!important;color:#8a7f76!important;}',
    R + '.projet-section-title{text-transform:none!important;letter-spacing:0!important;}',

    R + '#emptySelection .empty-icon{display:none!important;}',
    // la pastille reste dans la grille (largeur nulle) pour ne pas decaler les colonnes
    R + '.result-color,' + R + '.item-color{visibility:hidden!important;width:0!important;min-width:0!important;margin:0!important;padding:0!important;border:0!important;}',
    R + '.search-result{background:none!important;border-top:0!important;border-left:0!important;border-right:0!important;border-bottom:1px solid ' + HAIR + '!important;border-radius:0!important;box-shadow:none!important;}',
    R + '.result-nom{color:' + INK + '!important;}',
    R + '.result-tag{font-family:var(--sans,Segoe UI,sans-serif)!important;background:none!important;border:0!important;color:' + MUT + '!important;letter-spacing:0!important;}',
    R + '.btn-add{background:none!important;border:0!important;color:#5b534b!important;opacity:1!important;}',

    // --- la couleur de l'element : le symbole de la carte, en petit, juste apres le nom
    R + '.pwaSobreSym{display:inline-block!important;vertical-align:-2px!important;margin-left:7px!important;line-height:0!important;}',
    R + '.pwaSobreSym svg{display:block!important;width:14px!important;height:14px!important;}',

    // --- les lignes de compteurs en tete des onglets Projet, Recherche et Lexique sont masquees,
    // mais leurs chiffres restent affiches : le script les reporte la ou ils servent (bouton
    // "Toutes", lien "Par commune", champ et sous-onglet du Lexique, ligne du projet actuel).
    R + '#projetStatsLite,' + R + '#lexiqueStatsLite,' + R + '#datasetInfo{display:none!important;}',

    // --- teinte des icones : gris doux de la carte (--ink3), seul l'onglet ouvert en noir.
    // Le theme impose sa couleur aux svg : on fixe donc le trace lui-meme, avec un id de plus.
    R4 + '#panelTabs .panel-tab,' + R4 + '#panelHeaderActions button{color:#8a7f76!important;}',
    R4 + '#panelTabs .panel-tab.active{color:' + INK + '!important;}',
    R4 + '#panelTabs .tab-badge{color:inherit!important;}',
    R4 + 'button:not(.panel-tab) svg,' + R4 + 'button:not(.panel-tab) svg *,' + R4 + 'span[onclick] svg,' + R4 + 'span[onclick] svg *{color:#8a7f76!important;stroke:#8a7f76!important;}',

    // nom coupe faute de place (toponymes, selection) : le symbole garde sa place au bout du nom
    R + '.result-nom,' + R + '.cf-name,' + R + '.selection-item-name{position:relative!important;display:inline-block!important;max-width:100%!important;box-sizing:border-box!important;padding-right:22px!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important;vertical-align:bottom!important;width:fit-content!important;align-self:flex-start!important;justify-self:start!important;}',
    R + '.result-nom .pwaSobreSym,' + R + '.cf-name .pwaSobreSym,' + R + '.selection-item-name .pwaSobreSym{position:absolute!important;right:3px!important;top:50%!important;transform:translateY(-50%)!important;margin:0!important;}',
    R + '.selection-item .selection-item-name{flex:0 1 auto!important;min-width:0!important;}',
    // dans la liste des elements, le nom reste seul sur sa ligne (la mention des photos vient dessous)
    R + '.cf-info .cf-name{display:block!important;}',
    R + '.selection-item .btn-edit{margin-left:auto!important;}',

    // --- barres de defilement : le curseur seul, toujours visible (pas de rail, pas de fleches).
    // Le theme fixe scrollbar-width/color, qui priment sur les regles ::-webkit-scrollbar : on les
    // remet a auto pour reprendre la main, sauf la ou ces regles n'existent pas (Firefox).
    R4 + '*,' + 'html.pwaSobre body #modernDetailPanel,' + 'html.pwaSobre body #modernDetailPanel *{scrollbar-width:auto!important;scrollbar-color:auto!important;}',
    R4 + '*::-webkit-scrollbar,' + 'html.pwaSobre body #modernDetailPanel *::-webkit-scrollbar,' + 'html.pwaSobre body #modernDetailPanel::-webkit-scrollbar{width:8px!important;height:8px!important;background:transparent!important;}',
    R4 + '*::-webkit-scrollbar-track,' + 'html.pwaSobre body #modernDetailPanel::-webkit-scrollbar-track,' + 'html.pwaSobre body #modernDetailPanel *::-webkit-scrollbar-track{background:transparent!important;border:0!important;box-shadow:none!important;}',
    R4 + '*::-webkit-scrollbar-thumb,' + 'html.pwaSobre body #modernDetailPanel::-webkit-scrollbar-thumb,' + 'html.pwaSobre body #modernDetailPanel *::-webkit-scrollbar-thumb{background:#8a7f76!important;border-radius:4px!important;border:0!important;}',
    R4 + '*::-webkit-scrollbar-button,' + 'html.pwaSobre body #modernDetailPanel::-webkit-scrollbar-button,' + 'html.pwaSobre body #modernDetailPanel *::-webkit-scrollbar-button{display:none!important;width:0!important;height:0!important;}',
    '@supports not selector(::-webkit-scrollbar){' + R4 + '*,' + 'html.pwaSobre body #modernDetailPanel *{scrollbar-width:thin!important;scrollbar-color:#8a7f76 transparent!important;}}',
    R4 + '#panelTabs{scrollbar-width:none!important;}',

    // --- ORDINATEUR (panneau lateral) : le nom de l'onglet ouvert s'ecrit a cote de son icone, et les
    // sous-onglets Nouveau / Liste sont deux mots, l'ouvert souligne. Le telephone garde ses gelules.
    '@media (min-width:769px){' +
        R4 + '#panelTabs .panel-tab{flex:0 1 auto!important;padding:0 6px!important;}' +
        R4 + '#panelTabs .tab-badge{margin-left:2px!important;}' +
        R4 + '#panelTabs .panel-tab.active .tab-label{display:inline!important;margin-left:5px!important;font:600 13px/1 var(--sans,Segoe UI,sans-serif)!important;color:' + INK + '!important;}' +
        R4 + '#drawPanelTabs{gap:18px!important;padding:6px 14px 0!important;border-bottom:1px solid ' + HAIR + '!important;}' +
        R4 + '#drawPanelTabs .draw-tab{height:36px!important;padding:0!important;border-radius:0!important;background:none!important;color:#8a7f76!important;font-weight:400!important;}' +
        R4 + '#drawPanelTabs .draw-tab.active{background:none!important;color:' + INK + '!important;font-weight:600!important;box-shadow:inset 0 -2px 0 ' + INK + '!important;}' +
        R4 + '#drawPanelTabs .draw-tab.active .tab-badge{color:#8a7f76!important;}' +
    '}',

    // --- TELEPHONE : la barre d'onglets est en bas du panneau ouvert, sous le pouce ; une marge la separe
    // des boutons du systeme. La croix et le bouton d'agrandissement restent en haut, dans la bande de la
    // poignee. Panneau ferme, rien ne change (bouton loupe). L'ordinateur n'est pas concerne.
    '@media (max-width:768px){' +
        SC4 + ':not(.collapsed)>#panelHeader{order:99!important;flex:0 0 auto!important;position:static!important;height:auto!important;border-bottom:0!important;border-top:1px solid #9a948a!important;padding:0 0 calc(6px + env(safe-area-inset-bottom, 0px)) 0!important;box-sizing:border-box!important;}' +
        R4 + '#panelTabs{flex:1 1 100%!important;justify-content:space-around!important;height:54px!important;overflow:visible!important;}' +
        R4 + '#panelTabs .panel-tab{height:54px!important;overflow:visible!important;}' +
        // l'encoche passe sur le bord haut de la barre et pointe vers le contenu
        R4 + '#panelTabs .panel-tab.active::after{bottom:auto!important;top:-1px!important;transform:translateY(-50%) rotate(225deg)!important;}' +
        // la bande de la poignee s'eleve un peu pour loger la croix et l'agrandissement, a droite
        SC4 + ':not(.collapsed)>.pwaPoignee{flex:0 0 36px!important;height:36px!important;min-height:36px!important;}' +
        R4 + '#panelHeaderActions{position:absolute!important;top:1px!important;right:4px!important;left:auto!important;bottom:auto!important;height:34px!important;display:flex!important;align-items:center!important;gap:2px!important;margin:0!important;padding:0!important;background:none!important;box-shadow:none!important;z-index:3!important;}' +
        R4 + '#panelHeaderActions button{width:40px!important;height:34px!important;padding:0!important;display:flex!important;align-items:center!important;justify-content:center!important;}' +
    '}',

    // --- icones au trait (posees par le script ci-dessous)
    R + '.pwaSobreIco{width:18px!important;height:18px!important;display:block!important;stroke:currentColor!important;fill:none!important;stroke-width:1.7!important;stroke-linecap:round!important;stroke-linejoin:round!important;pointer-events:none!important;}',
    R + '[data-pwa-sobre]{align-items:center!important;justify-content:center!important;}',
    R + '#datasetInfo,' + R + '#datasetInfo span{font-family:var(--sans,Segoe UI,sans-serif)!important;letter-spacing:0!important;}'
    ].join('\n');

    // Glyphes heterogenes -> une seule famille d'icones au trait.
    var P = {
        plus: '<path d="M12 5v14M5 12h14"/>',
        crayon: '<path d="M4 20l1-4L16 5l3 3L8 19z"/><path d="M14 7l3 3"/>',
        chevron: '<path d="M9 5l7 7-7 7"/>',
        croix: '<path d="M6 6l12 12M18 6L6 18"/>',
        tourne: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v5h-5"/>',
        coche: '<rect x="4" y="4" width="16" height="16"/><path d="M8 12l3 3 5-6"/>',
        cadre: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
        anneau2: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5"/>',
        anneauPoint: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>',
        anneauPlein: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4" fill="currentColor"/>',
        anneau: '<circle cx="12" cy="12" r="8"/>',
        dossier: '<path d="M3 6h6l2 2h10v11H3z"/>',
        loupe: '<circle cx="11" cy="11" r="6"/><path d="M16 16l5 5"/>',
        epingle: '<path d="M12 21s-7-7-7-12a7 7 0 0 1 14 0c0 5-7 12-7 12z"/><circle cx="12" cy="9" r="2.5"/>',
        liste: '<path d="M5 7h14M5 12h14M5 17h14"/>',
        livre: '<path d="M5 4h13v16H5z"/><path d="M5 16h13"/>'
    };
    var ONGLETS = { projet: 'dossier', search: 'loupe', tabCustom: 'epingle', modifs: 'crayon', selection: 'liste', tabLexique: 'livre' };

    // Symbole de la carte en petit : epingle (point), contour (surface, toponyme), trait (ligne).
    function symbole(type, c) {
        if (type === 'pt') return '<svg viewBox="0 0 20 20"><path d="M10 19S3.5 11.6 3.5 7.6a6.5 6.5 0 0 1 13 0C16.5 11.6 10 19 10 19z" fill="' + c + '" stroke="#fff" stroke-width="1"/><circle cx="10" cy="7.6" r="2.3" fill="#fff"/></svg>';
        if (type === 'ln') return '<svg viewBox="0 0 20 20"><path d="M2.5 14.5 8 8l4 4 5.5-7.5" fill="none" stroke="' + c + '" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        return '<svg viewBox="0 0 20 20"><path d="M3.5 6 11 3l6 5-2.5 8.5H5.5z" fill="' + c + '" fill-opacity=".25" stroke="' + c + '" stroke-width="2" stroke-linejoin="round"/></svg>';
    }
    window._pwaSymbole = symbole;
    var GLYPHES = {
        '+': 'plus', '✎': 'crayon', '➤': 'chevron', '✕': 'croix', 'X': 'croix', '×': 'croix',
        '↻': 'tourne', '⟳': 'tourne', '☑': 'coche', '⛶': 'cadre',
        '◎': 'anneau2', '⊙': 'anneauPoint', '◉': 'anneauPlein', '○': 'anneau'
    };
    var LIBELLES = {
        btnZoomAll: 'Voir tout', btnPointsOnly: 'Points', btnIsolate: 'Isoler', btnExitIsolate: 'Tout afficher',
        btnMultiSelect: 'Multi-s\u00E9lection', btnClearAll: 'Effacer',
        btnUpdateSelection: 'Mettre \u00E0 jour', btnSaveSelection: 'Nouvelle', btnDeleteSelection: 'Supprimer'
    };
    var TEXTES = [
        [/^Elements personnalises/, 'Éléments personnalisés'],
        [/^Pret - /, 'Prêt - '],
        [/^Creer /, 'Créer ']
    ];

    function svg(nom) {
        return '<svg class="pwaSobreIco" viewBox="0 0 24 24" aria-hidden="true">' + P[nom] + '</svg>';
    }

    function clair(el) {
        var m = /rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s\/]+([\d.]+))?/.exec(getComputedStyle(el).backgroundColor || '');
        if (!m) return true;
        if (m[4] !== undefined && parseFloat(m[4]) < 0.5) return true;
        return (0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3]) > 150;
    }

    // Identifiants des projets rattaches a cette carte (voir chargerListeProjets2 de la carte).
    function projetsRattaches() {
        var vus = {}, ids = [];
        var a = (typeof window.PROJETS_DISPONIBLES !== 'undefined' && window.PROJETS_DISPONIBLES) || [];
        var b = (typeof window._projetsAssociesCarte !== 'undefined' && window._projetsAssociesCarte) || [];
        a.concat(b).forEach(function (pp) {
            var id = pp && parseInt(pp.id, 10);
            if (id > 0 && !vus[id]) { vus[id] = true; ids.push(id); }
        });
        return ids.sort(function (x, y) { return x - y; });
    }
    var enCours = false;
    function passe() {
        var sc = document.getElementById('searchContainer');
        if (!sc) return;
        enCours = true;
        try {
            // onglet Selection : le libelle a la place du glyphe (l'infobulle garde le texte long)
            for (var idb in LIBELLES) {
                var bt = document.getElementById(idb);
                if (bt && sc.contains(bt) && bt.textContent !== LIBELLES[idb]) bt.textContent = LIBELLES[idb];
            }
            // glyphes -> icones (le bouton garde son onclick ; seul son contenu change)
            var cibles = sc.querySelectorAll('button, span[onclick]');
            for (var i = 0; i < cibles.length; i++) {
                var el = cibles[i];
                if (el.children.length) continue;
                var t = (el.textContent || '').trim();
                var nom = GLYPHES[t];
                if (!nom) continue;
                if (!el.getAttribute('aria-label') && el.title) el.setAttribute('aria-label', el.title);
                el.setAttribute('data-pwa-sobre', t);
                el.innerHTML = svg(nom);
            }
            // couleur de l'element -> symbole de la carte devant la categorie ; il dit aussi
            // la nature de l'element, le prefixe [P] du nom devient donc inutile
            var lignes = sc.querySelectorAll('.correction-item, .custom-feature-item, .cf-item, .search-result');
            for (var q = 0; q < lignes.length; q++) {
                var li = lignes[q], coul = '', cat = null, nomEl = null, hote = null, type = 'pg';
                if (li.classList.contains('search-result')) {
                    var rc = li.querySelector('.result-color');
                    coul = rc ? rc.style.backgroundColor : '';
                    cat = li.querySelector('.result-commune');
                    hote = li.querySelector('.result-nom');
                } else {
                    coul = li.style.borderLeftColor;
                    var dv = li.querySelectorAll('.correction-item-content > div');
                    cat = li.querySelector('.cf-category') || dv[1];
                    nomEl = dv[0] || null;
                    hote = li.querySelector('.cf-name') || nomEl;
                    if (li.classList.contains('point')) type = 'pt';
                    else if (li.classList.contains('polyline')) type = 'ln';
                    else if (li.classList.contains('polygon')) type = 'pg';
                    else type = 'pt';
                }
                if (!coul || !hote) continue;
                if (nomEl && !nomEl.children.length) {
                    var mm = /^\[([A-Za-z])\]\s*/.exec(nomEl.textContent);
                    if (mm) {
                        li.setAttribute('data-pwa-type', mm[1].toUpperCase());
                        nomEl.textContent = nomEl.textContent.replace(/^\[[A-Za-z]\]\s*/, '');
                    }
                }
                // le type releve dans le prefixe est garde sur la ligne : il doit survivre aux passes suivantes
                var tp = li.getAttribute('data-pwa-type');
                if (tp) type = (tp === 'P') ? 'pt' : (tp === 'L' ? 'ln' : 'pg');
                var cle = type + '|' + coul;
                var sy = hote.querySelector('.pwaSobreSym');
                if (sy && sy.getAttribute('data-c') === cle) continue;
                if (!sy) { sy = document.createElement('span'); sy.className = 'pwaSobreSym'; hote.appendChild(sy); }
                sy.setAttribute('data-c', cle);
                sy.innerHTML = symbole(type, coul);
            }
            // onglets principaux : une icone au trait par onglet
            var tabs = sc.querySelectorAll('#panelTabs .panel-tab');
            for (var u = 0; u < tabs.length; u++) {
                var tb = tabs[u], ic = tb.querySelector('.tab-icon');
                var nomIc = ONGLETS[tb.getAttribute('data-tab') || tb.getAttribute('data-modern-tab')];
                if (!ic || !nomIc || ic.getAttribute('data-pwa-ico') === nomIc) continue;
                ic.setAttribute('data-pwa-ico', nomIc);
                ic.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + P[nomIc] + '</svg>';
                if (!tb.getAttribute('aria-label') && tb.title) tb.setAttribute('aria-label', tb.title);
            }
            // compteurs : lus dans les lignes masquees (que la carte tient a jour) et reportes
            var lis = function (id) {
                var e = document.getElementById(id), o = [];
                if (e) { var sp = e.querySelectorAll('span:not(.sep)'); for (var z = 0; z < sp.length; z++) o.push((sp[z].textContent || '').trim()); }
                return o;
            };
            var nb = function (liste, mot) {
                for (var z = 0; z < liste.length; z++) { if (liste[z].indexOf(mot) !== -1) { var m2 = /[\d][\d\s.,]*/.exec(liste[z]); return m2 ? m2[0].trim() : ''; } }
                return '';
            };
            var dsI = lis('datasetInfo'), nTopo = nb(dsI, 'toponyme'), nCom = nb(dsI, 'commune');
            var toutes = sc.querySelector('.commune-chip[data-commune=""]');
            if (toutes && nTopo) {
                var sm = toutes.querySelector('small');
                if (!sm) { sm = document.createElement('small'); toutes.appendChild(document.createTextNode(' ')); toutes.appendChild(sm); }
                if (sm.textContent !== nTopo) sm.textContent = nTopo;
            }
            var parCom = sc.querySelector('#searchHints .hint[data-hint="/"]');
            if (parCom && nCom) { var tc = 'Par commune (' + nCom + ')'; if (parCom.textContent !== tc) parCom.textContent = tc; }
            var lxI = lis('lexiqueStatsLite'), nTer = nb(lxI, 'terme'), nCtb = nb(lxI, 'contribution');
            var lxIn = document.getElementById('lexiqueSearchInput');
            if (lxIn && nTer) { var ph = 'Rechercher parmi ' + nTer + ' termes...'; if (lxIn.placeholder !== ph) lxIn.placeholder = ph; }
            var lxTabs = sc.querySelectorAll('#lexiqueTabs .lex-tab');
            if (lxTabs.length > 1 && nCtb) { var tl = 'Contribuer (' + nCtb + ')'; if (lxTabs[1].textContent !== tl) lxTabs[1].textContent = tl; }
            // onglet Selection : meme symbole apres le nom. Le type vient des donnees de la selection
            // (toponyme = parcelle ; element personnalise = point, ligne ou surface selon sa geometrie).
            var selRows = sc.querySelectorAll('#selectionList .selection-item');
            if (selRows.length) {
                var selIt = (typeof window.selectedItems !== 'undefined' && window.selectedItems) || [];
                var cfd = null; try { cfd = (typeof customFeaturesData !== 'undefined') ? customFeaturesData : null; } catch (eCf) { cfd = null; }
                var pris = {};
                for (var sr = 0; sr < selRows.length; sr++) {
                    var nomS = selRows[sr].querySelector('.selection-item-name'), rcS = selRows[sr].querySelector('.result-color');
                    var coulS = rcS ? rcS.style.backgroundColor : '';
                    if (!nomS || !coulS) continue;
                    var typeS = 'pg', titreS = nomS.getAttribute('title') || '';
                    for (var si = 0; si < selIt.length; si++) {
                        var it = selIt[si];
                        if (pris[si] || !it || (it.nom + ' (' + it.commune + ')') !== titreS) continue;
                        pris[si] = true;
                        if (it.isCustomFeature) {
                            typeS = it.polygon ? 'pg' : 'pt';
                            if (cfd && it.polygon) {
                                for (var ci = 0; ci < cfd.length; ci++) {
                                    if (cfd[ci] && cfd[ci].id === it.customFeatureId) { if (cfd[ci].geometry && cfd[ci].geometry.type === 'LineString') typeS = 'ln'; break; }
                                }
                            }
                        }
                        break;
                    }
                    var cleS = typeS + '|' + coulS, syS = nomS.querySelector('.pwaSobreSym');
                    if (syS && syS.getAttribute('data-c') === cleS) continue;
                    if (!syS) { syS = document.createElement('span'); syS.className = 'pwaSobreSym'; nomS.appendChild(syS); }
                    syS.setAttribute('data-c', cleS);
                    syS.innerHTML = symbole(typeS, coulS);
                }
            }
            // projets rattaches a la carte : liste d'origine de la carte + projets associes depuis
            // (crees sur cette carte ou rattaches par l'administration), sans doublon
            var rat = projetsRattaches();
            var pc = document.getElementById('projetActuelInfo');
            if (pc) {
                var ln = pc.querySelector('.pwaSobreNb');
                if (!ln) { ln = document.createElement('span'); ln.className = 'pwaSobreNb'; pc.appendChild(ln); }
                // elements personnalises : ceux du projet ACTIF seulement (compteur tenu par la carte)
                var cfc = document.getElementById('customFeatureCount');
                var nAct = cfc ? (cfc.textContent || '').trim() : '';
                var morceaux = [], detail = [];
                if (/^\d+$/.test(nAct)) {
                    var unEl = (nAct === '1' || nAct === '0');
                    morceaux.push(nAct + (unEl ? ' élément' : ' éléments'));
                    detail.push(nAct + (unEl ? ' élément personnalisé' : ' éléments personnalisés') + ' dans ce projet');
                }
                if (rat.length) {
                    morceaux.push(rat.length + (rat.length > 1 ? ' projets' : ' projet'));
                    detail.push(rat.length + (rat.length > 1 ? ' projets rattachés' : ' projet rattaché') + ' à cette carte');
                }
                var tp2 = morceaux.join(' · ');
                if (ln.title !== detail.join(' ; ')) ln.title = detail.join(' ; ');
                if (ln.textContent !== tp2) ln.textContent = tp2;
            }
            // selection vide : on y met des toponymes comme des elements du projet, d'ou "element"
            var evT = sc.querySelector('#emptySelection .empty-text');
            if (evT && /toponyme/i.test(evT.textContent)) evT.textContent = 'Aucun élément sélectionné';
            var evH = sc.querySelector('#emptySelection .empty-hint');
            if (evH && /toponyme/i.test(evH.textContent)) evH.textContent = 'Rechercher puis ajouter des éléments';
            // l'identifiant "(ID: 58)" est mis en retrait du nom ; le texte lu par la carte reste identique
            var pn = document.getElementById('projetActuelNom');
            if (pn && !pn.children.length) {
                var mi = /^(.*?)\s*(\(ID:\s*\d+\))\s*$/.exec(pn.textContent || '');
                if (mi) {
                    pn.textContent = '';
                    pn.appendChild(document.createTextNode(mi[1] + ' '));
                    var smi = document.createElement('small'); smi.className = 'pwaSobreId'; smi.textContent = mi[2]; smi.setAttribute('data-court', mi[2].replace(/[()]/g, '').replace(':', ''));
                    pn.appendChild(smi);
                }
            }
            // "Copier vers un autre projet" : sans la petite fleche devant
            var bcp = document.getElementById('btnCopyToProject');
            if (bcp && !bcp.children.length && /^\s*↗/.test(bcp.textContent)) bcp.textContent = bcp.textContent.replace(/^\s*↗\s*/, '');
            // libelles
            var lab = sc.querySelector('.panel-tab[data-tab="modifs"] .tab-label');
            if (lab && lab.textContent !== 'Modifs') lab.textContent = 'Modifs';
            var pl = sc.querySelector('#projetSelectBar label');
            if (pl && /:\s*$/.test(pl.textContent)) pl.textContent = pl.textContent.replace(/\s*:\s*$/, '');
            var tm = document.getElementById('tabModifs');
            if (tm) {
                var a = !!document.getElementById('modifsStatsLite');
                if (tm.classList.contains('pwaSobreStats') !== a) tm.classList.toggle('pwaSobreStats', a);
            }
            var titres = sc.querySelectorAll('#correctionsList > div:not(.correction-item), #drawStatus, .projet-section-title, .btn-projet');
            for (var j = 0; j < titres.length; j++) {
                var d = titres[j];
                if (d.children.length) continue;
                for (var k = 0; k < TEXTES.length; k++) {
                    if (TEXTES[k][0].test(d.textContent)) d.textContent = d.textContent.replace(TEXTES[k][0], TEXTES[k][1]);
                }
            }
        } catch (e) { /* habillage seulement : ne jamais casser la carte */ }
        enCours = false;
    }

    var prevu = null;
    function planifie() {
        if (enCours || prevu) return;
        prevu = setTimeout(function () { prevu = null; passe(); }, 60);
    }

    function demarre() {
        var sc = document.getElementById('searchContainer');
        if (!sc || !document.body) { setTimeout(demarre, 500); return; }
        if (!clair(sc)) return; // ancien theme sombre : on ne touche a rien
        if (!document.getElementById('pwaSobreStyle')) {
            var st = document.createElement('style');
            st.id = 'pwaSobreStyle';
            st.textContent = css;
            document.head.appendChild(st);
        }
        document.documentElement.classList.add('pwaSobre');
        var pt0 = document.getElementById('panelTabs'); if (pt0) pt0.scrollLeft = 0;
        passe();
        try {
            new MutationObserver(planifie).observe(sc, { childList: true, subtree: true, characterData: true });
        } catch (e) {}
        // la feuille doit rester la derniere : le theme injecte parfois les siennes apres coup
        setTimeout(function () {
            var s = document.getElementById('pwaSobreStyle');
            if (s && s !== document.head.lastElementChild) document.head.appendChild(s);
            passe();
        }, 4000);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(demarre, 800); });
    else setTimeout(demarre, 800);
})();

// =====================================================================
// pwaGardeResultats - la liste des resultats de recherche (toponymes d'une
// commune, recherche par nom) ne se vide plus quand on clique sur la carte.
// La carte la vidait a tout clic hors du panneau (heritage de l'ancienne
// liste deroulante). Pendant ce clic, on rend sans effet le vidage de la
// liste : rien n'est retire de l'ecran, donc rien ne clignote.
// =====================================================================
(function pwaGardeResultats() {
    if (window._pwaGardeResultats) return;
    window._pwaGardeResultats = true;
    var desc = null;
    try { desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML'); } catch (e0) { desc = null; }
    document.addEventListener('click', function (e) {
        var sc = document.getElementById('searchContainer');
        var res = document.getElementById('searchResults');
        if (!sc || !res || !res.firstChild || sc.contains(e.target)) return;
        if (!desc || !desc.set || !desc.get || res._pwaGarde) return;
        // le temps de ce clic, vider la liste (innerHTML = '') est sans effet ; tout autre contenu passe
        res._pwaGarde = true;
        try {
            Object.defineProperty(res, 'innerHTML', {
                configurable: true,
                get: function () { return desc.get.call(this); },
                set: function (v) { if (v !== '') desc.set.call(this, v); }
            });
        } catch (e1) { res._pwaGarde = false; return; }
        setTimeout(function () { try { delete res.innerHTML; } catch (e2) {} res._pwaGarde = false; }, 0);
    }, true);
})();

// =====================================================================
// pwaLectureDescription - dans la fiche de droite, un bouton pose sur la
// description d'un element ouvre la fenetre de resume de la carte (celle
// qui existe deja : titre, categorie, description, coordonnees...), telle
// quelle, a sa taille habituelle. Cette fenetre porte son propre bouton
// plein ecran pour l'agrandir. Ordinateur seulement.
// =====================================================================
(function pwaLectureDescription() {
    if (window._pwaLectureDescription) return;
    window._pwaLectureDescription = true;
    var grand = window.matchMedia ? window.matchMedia('(min-width: 769px)') : null;
    var COINS = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
    var G = 'html body #detailCustomModal #detailCustomModalContent.detail-expanded';
    var FF = 'html.pwaSobre body #modernDetailPanel#modernDetailPanel#modernDetailPanel ';
    var MM = 'html.pwaSobre body #detailCustomModal#detailCustomModal#detailCustomModal ';
    var FT = FF + '.detail-section-title,' + MM + '.detail-section-title';
    var AGR = "url(\"data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%236a4638%27 stroke-width=%271.8%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27%3E%3Cpath d=%27M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5%27/%3E%3C/svg%3E\")";
    var RED = "url(\"data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%236a4638%27 stroke-width=%271.8%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27%3E%3Cpath d=%27M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5%27/%3E%3C/svg%3E\")";

    function style() {
        if (document.getElementById('pwaLectureStyle')) return;
        var st = document.createElement('style');
        st.id = 'pwaLectureStyle';
        st.textContent =
            '#modernDetailPanel .pwaLectureHote{position:relative!important;padding-right:34px!important;}' +
            '#modernDetailPanel .pwaLectureBtn{position:absolute;top:4px;right:4px;width:26px;height:26px;padding:0;display:flex;align-items:center;justify-content:center;background:none;border:1px solid #cfd4d2;border-radius:2px;color:#8a7f76;cursor:pointer;}' +
            '#modernDetailPanel .pwaLectureBtn:hover{color:#262330;border-color:#8a7f76;}' +
            '@media (max-width:768px){#modernDetailPanel .pwaLectureBtn{display:none!important;}#modernDetailPanel .pwaLectureHote{padding-right:8px!important;}}' +
            // la fenetre de resume, en grand : memes rubriques, memes couleurs, seulement plus large et plus lisible ;
            // elle passe devant la fiche, qui sinon en masquerait le bord droit
            'html body #detailCustomModal.pwaResumeDevant{z-index:100300!important;}' +
            // l'arriere-plan de la fenetre de resume n'est plus floute (il reste legerement assombri)
            'html body #detailCustomModal#detailCustomModal#detailCustomModal,html body #detailCustomModal#detailCustomModal#detailCustomModal.active{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;}' +
            // le bouton plein ecran de la fenetre de resume (present dans la carte, jamais affiche jusqu'ici)
            '@media (min-width:769px){html body #detailCustomModal #btnDetailExpand{display:inline-flex!important;align-items:center!important;justify-content:center!important;width:34px!important;height:34px!important;flex:0 0 34px!important;margin:0 4px 0 auto!important;padding:0!important;border:0!important;background-color:transparent!important;background-repeat:no-repeat!important;background-position:center!important;background-size:20px 20px!important;background-image:' + AGR + '!important;font-size:0!important;color:transparent!important;cursor:pointer!important;}}' +
            G + ' #btnDetailExpand{background-image:' + RED + '!important;}' +
            G + '{width:min(1180px,96vw)!important;max-width:none!important;height:94vh!important;max-height:94vh!important;box-sizing:border-box!important;padding:28px 36px!important;}' +
            G + ' .detail-title{font-size:26px!important;line-height:1.25!important;}' +
            G + ' .detail-category{font-size:15px!important;}' +
            G + ' .detail-section-title{font-size:16px!important;}' +
            G + ' .detail-section-content,' + G + ' .detail-section-content *{font-size:19px!important;line-height:1.6!important;}' +
            // fiche et resume sans liseré : titres de section noirs soulignes d'un filet, categorie en texte gris,
            // description de la fiche sous son propre titre, texte noir sans fond, symbole de la carte apres le nom
            FT + '{border-left:0!important;padding-left:0!important;margin-left:0!important;background:none!important;color:#262330!important;font-weight:600!important;border-bottom:1px solid #e0e4e3!important;padding-bottom:5px!important;}' +
            MM + '.detail-category{background:none!important;border:0!important;border-radius:0!important;padding:0!important;color:#8a7f76!important;font-weight:400!important;}' +
            FF + '.detail-body .detail-section>div[style*="border-left"]{border-left:0!important;background:none!important;border-radius:0!important;padding:0!important;margin-top:0!important;font-size:14px!important;line-height:1.5!important;color:#262330!important;}' +
            '@media (min-width:769px){' + FF + '.detail-body .detail-section>div.pwaLectureHote{padding-right:34px!important;}}' +
            FF + '.pwaDescChamp{margin:18px 0 8px 0!important;}' +
            // etiquettes (tags) en gris-bleu, dans les formulaires comme dans les fiches (demande du 2026-12-05)
            'html body .user-category-tag.user-category-tag.user-category-tag,html body #drawTagsContainer#drawTagsContainer>span{background:#e7ecf1!important;color:#3d4a57!important;border:1px solid #c9d3dc!important;}' +
            // fenetre de detail d'un terme du lexique : meme habillage clair que les autres fenetres (2026-12-06)
            'html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-content{background:#fbfbfa!important;color:#262330!important;border:0!important;border-radius:10px!important;box-shadow:0 8px 30px rgba(0,0,0,.28)!important;font-family:var(--sans,Archivo,Segoe UI,sans-serif)!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-titre{color:#262330!important;font:600 18px/1.3 var(--sans,Archivo,Segoe UI,sans-serif)!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-close{background:none!important;border:0!important;color:#8a7f76!important;box-shadow:none!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-variantes{color:#8a7f76!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-variantes strong{color:#262330!important;font-weight:600!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-def{background:none!important;border:0!important;border-top:1px solid #e0e4e3!important;border-radius:0!important;padding:10px 0!important;margin:0!important;box-shadow:none!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-def-texte{color:#262330!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-def-source{color:#8a7f76!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-nodef{color:#8a7f76!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-cat{border-top:1px solid #e0e4e3!important;padding-top:10px!important;margin-bottom:0!important;}html body #lexiqueModal#lexiqueModal#lexiqueModal .lexique-modal-cat span{background:none!important;border:0!important;border-radius:0!important;padding:0!important;color:#8a7f76!important;font-weight:400!important;}' +
            // Le bouton des calques est masque par la carte quand le panneau est agrandi (classe
            // panel-is-expanded sur le body). Cette classe restait posee apres fermeture ou masquage
            // du panneau (par exemple a l'ouverture d'une fiche) : le bouton ne revenait plus.
            // Il n'est desormais masque que si le panneau est reellement ouvert ET agrandi (2026-12-06).
            'html body.panel-is-expanded:has(#searchContainer.collapsed) #modernLayerControl#modernLayerControl,' +
            'html body.panel-is-expanded:not(:has(#searchContainer.panel-expanded)) #modernLayerControl#modernLayerControl,' +
            'html body.panel-is-expanded.detail-open #modernLayerControl#modernLayerControl{display:block!important;}' +
            // le bouton + des etiquettes, dans la meme teinte
            'html body #cfEditTagAddBtn#cfEditTagAddBtn,html body #drawTagInput#drawTagInput+button{background:#e7ecf1!important;color:#3d4a57!important;border:1px solid #c9d3dc!important;}' +
            '.pwaPcSection .pwaPcTerme{font:400 14px/1.5 var(--sans,Archivo,Segoe UI,sans-serif);color:#262330;}' +
            '.pwaPcSection .pwaPcTerme a{color:#262330;text-decoration:underline;text-decoration-color:#aeb4b2;text-underline-offset:3px;}' +
            '.pwaPcSection .pwaPcId{font:400 12px/1.5 "DM Mono",ui-monospace,monospace;color:#8a7f76;margin-left:6px;}' +
            FF + '.hypotheses-header{border-left:0!important;padding-left:0!important;color:#262330!important;}' +
            FF + '.pwaSobreSym,' + MM + '.pwaSobreSym{display:inline-block!important;vertical-align:-2px!important;margin-left:8px!important;line-height:0!important;}' +
            FF + '.pwaSobreSym svg,' + MM + '.pwaSobreSym svg{display:block!important;width:16px!important;height:16px!important;}' +
            MM + '#detailCustomModalContent.detail-expanded .pwaSobreSym svg{width:21px!important;height:21px!important;}' +
            G + '::-webkit-scrollbar{width:8px;background:transparent;}' + G + '::-webkit-scrollbar-track{background:transparent;}' +
            G + '::-webkit-scrollbar-thumb{background:#8a7f76;border-radius:4px;}' + G + '::-webkit-scrollbar-button{display:none;width:0;height:0;}';
        document.head.appendChild(st);
    }

    // Le symbole de la carte (epingle, trait, contour) a la couleur de l'element, apres son nom.
    function marque(hote, type, coul) {
        if (!hote) return;
        var sy = hote.querySelector('.pwaSobreSym');
        if (!type || !coul || !window._pwaSymbole) { if (sy) sy.remove(); return; }
        var cle = type + '|' + coul;
        if (sy && sy.getAttribute('data-c') === cle) return;
        if (!sy) { sy = document.createElement('span'); sy.className = 'pwaSobreSym'; sy.setAttribute('aria-hidden', 'true'); hote.appendChild(sy); }
        sy.setAttribute('data-c', cle);
        sy.innerHTML = window._pwaSymbole(type, coul);
    }
    function typeGeo(t) { return /point/i.test(t || '') ? 'pt' : (/lign|line/i.test(t || '') ? 'ln' : 'pg'); }
    function symboleFiche() {
        var pan = document.getElementById('modernDetailPanel');
        var titre = document.getElementById('modernDetailTitle');
        if (!pan || !titre) return;
        // un element personnalise porte un champ "Type" dont la valeur est a sa couleur
        var champs = pan.querySelectorAll('.detail-body .detail-field'), type = '', coul = '';
        for (var i = 0; i < champs.length; i++) {
            var lb = champs[i].querySelector('label'), v = champs[i].querySelector('.value');
            if (lb && v && serre(lb.textContent) === 'Type' && v.style && v.style.color) { type = typeGeo(v.textContent); coul = v.style.color; break; }
        }
        marque(titre, type, coul);
    }
    // Termes PACTOLS d'un element, affiches dans la fiche et le resume : libelle (lien vers la notice
    // du thesaurus) et identifiant (2026-12-06).
    function htmlPactols(liste) {
        return liste.map(function (x) {
            var lab = String(x.label || '').replace(/[<>&"]/g, ''), uri = String(x.uri || '').replace(/["<>]/g, '');
            var idt = String(x.id || '').replace(/[<>&"]/g, '');
            return '<div class="pwaPcTerme">' + (/^https?:/.test(uri) ? '<a href="' + uri + '" target="_blank" rel="noopener">' + lab + '</a>' : lab)
                + (idt ? ' <span class="pwaPcId">n° ' + idt + '</span>' : '') + '</div>';
        }).join('');
    }
    function listePactols(f) {
        var l = f && f.pactols;
        if (typeof l === 'string') { try { l = JSON.parse(l); } catch (e) { l = null; } }
        return (Array.isArray(l) ? l : []).filter(function (x) { return x && x.label; });
    }
    function poseSection(hote, avant, id, liste) {
        var ex = document.getElementById(id);
        var cle = JSON.stringify(liste);
        if (!liste.length) { if (ex) ex.remove(); return; }
        if (ex && ex.getAttribute('data-c') === cle && ex.parentNode === hote) return;
        if (ex) ex.remove();
        var s = document.createElement('div');
        s.className = 'detail-section pwaPcSection'; s.id = id; s.setAttribute('data-c', cle);
        s.innerHTML = '<div class="detail-section-title">Thésaurus PACTOLS</div><div class="pwaPcListe2">' + htmlPactols(liste) + '</div>';
        if (avant && avant.parentNode === hote) hote.insertBefore(s, avant.nextSibling); else hote.appendChild(s);
    }
    function pactolsResume() {
        var c = document.getElementById('detailCustomModalContent'), f = null;
        try { f = (typeof currentDetailFeature !== 'undefined') ? currentDetailFeature : null; } catch (e) { f = null; }
        if (!c) return;
        var desc = document.getElementById('detailDescSection') || c.querySelector('.detail-header');
        poseSection(desc ? desc.parentNode : c, desc, 'pwaPactolsResume', listePactols(f));
    }
    function pactolsFiche() {
        var pan = document.getElementById('modernDetailPanel'), corps = document.getElementById('modernDetailBody');
        var tEl = document.getElementById('modernDetailTitle');
        if (!pan || !corps || !tEl) return;
        var liste = [];
        // seulement pour un element personnalise (il porte un champ "Type" colore), retrouve par son nom
        var perso = [].some.call(corps.querySelectorAll('.detail-field'), function (ch) {
            var lb = ch.querySelector('label'), v = ch.querySelector('.value');
            return lb && v && serre(lb.textContent) === 'Type' && v.style && v.style.color;
        });
        if (perso) {
            try {
                var nom = serre(tEl.firstChild && tEl.firstChild.nodeType === 3 ? tEl.firstChild.textContent : tEl.textContent);
                var memes = customFeaturesData.filter(function (x) { return x && serre(x.name) === nom; });
                if (memes.length === 1) liste = listePactols(memes[0]);
                else if (memes.length > 1) { var avec = memes.filter(function (x) { return listePactols(x).length; }); if (avec.length === 1 && memes.every(function (x) { return x === avec[0] || !listePactols(x).length; }) && memes.length === 1) liste = listePactols(avec[0]); }
            } catch (e) {}
        }
        var premiere = corps.querySelector('.detail-section');
        poseSection(corps, premiere, 'pwaPactolsFiche', liste);
    }
    function symboleResume() {
        pactolsResume();
        var titre = document.getElementById('detailTitle'), f = null;
        try { f = (typeof currentDetailFeature !== 'undefined') ? currentDetailFeature : null; } catch (e) { f = null; }
        if (!titre) return;
        if (!f || serre(f.name) !== serre(titre.textContent)) { marque(titre, '', ''); return; }
        marque(titre, typeGeo(f.geometry && f.geometry.type), f.color || '#4CAF50');
    }

    function serre(t) { return (t || '').replace(/\s+/g, ' ').trim(); }

    // L'element affiche dans la fiche : retrouve par son nom, puis par le debut de sa description.
    function elementDeLaFiche(bloc) {
        var d = null;
        try { d = (typeof customFeaturesData !== 'undefined') ? customFeaturesData : null; } catch (e) { d = null; }
        if (!d) return null;
        var pan = document.getElementById('modernDetailPanel');
        var tEl = pan ? pan.querySelector('.detail-header .detail-title') : null;
        var nom = serre(tEl ? tEl.textContent : '');
        var copie = bloc.cloneNode(true);
        var bt = copie.querySelector('.pwaLectureBtn'); if (bt) bt.remove();
        var debut = serre(copie.textContent).slice(0, 60);
        var memeNom = d.filter(function (f) { return f && serre(f.name) === nom; });
        if (memeNom.length === 1) return memeNom[0];
        var cand = (memeNom.length ? memeNom : d).filter(function (f) { return f && serre(f.description).slice(0, 60) === debut; });
        return cand.length ? cand[0] : (memeNom[0] || null);
    }

    function ouvrir(bloc) {
        var f = elementDeLaFiche(bloc);
        if (!f || typeof window.openDetailModal !== 'function') return;
        window.openDetailModal(f.id);
        var c = document.getElementById('detailCustomModalContent');
        var mo = document.getElementById('detailCustomModal');
        if (c) c.scrollTop = 0;
        if (mo) mo.classList.add('pwaResumeDevant');
    }

    function poser() {
        var pan = document.getElementById('modernDetailPanel');
        if (!pan) return;
        // la description recoit un titre de section, comme dans la fenetre de resume
        var descs = pan.querySelectorAll('.detail-body .detail-section > div[style*="border-left"]');
        for (var k = 0; k < descs.length; k++) {
            var av = descs[k].previousElementSibling;
            if (av && av.classList.contains('pwaDescChamp')) continue;
            var ch = document.createElement('div'); ch.className = 'detail-section-title pwaDescChamp'; ch.textContent = 'Description';
            descs[k].parentNode.insertBefore(ch, descs[k]);
        }
        symboleFiche();
        pactolsFiche();
        if (grand && !grand.matches) return;
        // la description d'un element : le bloc a filet de couleur, sous la grille des champs
        var blocs = pan.querySelectorAll('.detail-body .detail-section > div[style*="border-left"]');
        for (var i = 0; i < blocs.length; i++) {
            var bl = blocs[i];
            if (bl.querySelector('.pwaLectureBtn') || (bl.textContent || '').trim().length < 80) continue;
            bl.classList.add('pwaLectureHote');
            var b = document.createElement('button');
            b.type = 'button'; b.className = 'pwaLectureBtn';
            b.title = 'Ouvrir le r\u00E9sum\u00E9'; b.setAttribute('aria-label', 'Ouvrir le r\u00E9sum\u00E9');
            b.innerHTML = COINS;
            (function (cible) { b.addEventListener('click', function (e) { e.stopPropagation(); ouvrir(cible); }); })(bl);
            bl.appendChild(b);
        }
    }

    function demarre() {
        var pan = document.getElementById('modernDetailPanel');
        var mod = document.getElementById('detailCustomModal');
        if (!pan || !mod) { setTimeout(demarre, 800); return; }
        style();
        poser();
        symboleResume();
        var prevu = null;
        try {
            new MutationObserver(function () { if (prevu) return; prevu = setTimeout(function () { prevu = null; poser(); }, 80); })
                .observe(pan, { childList: true, subtree: true });
            // agrandie, la fenetre passe devant la fiche ; fermee, elle reprend son rang (et sa taille : la carte s'en charge)
            var cont = document.getElementById('detailCustomModalContent');
            var prevuR = null;
            if (cont) new MutationObserver(function () { if (prevuR) return; prevuR = setTimeout(function () { prevuR = null; symboleResume(); }, 60); })
                .observe(cont, { childList: true, subtree: true });
            if (cont) new MutationObserver(function () { mod.classList.toggle('pwaResumeDevant', cont.classList.contains('detail-expanded') && mod.classList.contains('active')); })
                .observe(cont, { attributes: true, attributeFilter: ['class'] });
            new MutationObserver(function () {
                // garde indispensable : retirer une classe absente reecrit quand meme l'attribut et
                // relancerait cet observateur sans fin
                if (!mod.classList.contains('active') && mod.classList.contains('pwaResumeDevant')) {
                    mod.classList.remove('pwaResumeDevant');
                }
            }).observe(mod, { attributes: true, attributeFilter: ['class'] });
        } catch (e) {}
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(demarre, 900); });
    else setTimeout(demarre, 900);
})();

// =====================================================================
// pwaMasquesParCarte - desactiver une fonction sur une carte precise, sans
// toucher aux autres. Le reglage se fait dans l'administration (fenetre
// "Defauts" de la carte, rubrique "Fonctions desactivees") : il est
// enregistre dans cartes.default_state.fonctions_off et lu ici au
// chargement. Le bouton est masque et la fonction derriere neutralisee.
// Le dernier reglage lu est garde sur l'appareil : il s'applique des
// l'ouverture suivante, meme hors ligne.
// Limite : c'est un retrait cote navigateur, pas une interdiction.
// La liste ci-dessous doit rester la meme que FONCTIONS_CARTE dans la
// page d'administration (cles identiques).
// =====================================================================
(function pwaMasquesParCarte() {
    if (window._pwaMasquesParCarte) return;
    window._pwaMasquesParCarte = true;

    // fonction -> elements a masquer, fonctions a neutraliser
    var ELEMENTS = {
        rapport:          { masque: ['#btnExportSelRapport'], fonctions: ['exportSelectionRapport'] },
        export_complet:   { masque: ['#btnExportSelComplet'], fonctions: ['exportSelectionComplet'] },
        export_selection: { masque: ['#btnExportSelGeo', '#btnExportSelJson'], fonctions: ['exportSelectionGeoJson', 'exportSelectionJson'] },
        copie_projet:     { masque: ['#btnCopyToProject'], fonctions: [] },
        export_modifs:    { masque: ['#btnExport', '#btnExportShp'], fonctions: ['exportCorrections', 'exportGeoJSON'] },
        import_modifs:    { masque: ['#btnImport'], fonctions: [] },
        gpx:              { masque: ['#searchContainer .pwaGpx'], fonctions: [] },
        lexique:          { masque: ['#searchContainer .panel-tab[data-modern-tab="tabLexique"]', '#lexiqueFloatBtn'], fonctions: [] },
        creation_projet:  { masque: ['#tabProjet .projet-section:has(#newProjetNom2)'], fonctions: ['creerNouveauProjet2'] },
        diffusion:        { masque: ['#tabProjet .projet-section:has(#diffuserQrBtn)'], fonctions: [] }
    };

    // Reglage de depart, applique tant que l'administration n'a rien enregistre pour la carte
    // (meme table que DEFAUTS_FONCTIONS_OFF dans la page d'administration).
    var DEPART = { '2b273.html': ['rapport', 'export_complet'] };
    var fichier = '';
    try { fichier = decodeURIComponent(location.pathname.split('/').pop() || '').toLowerCase(); } catch (e0) { fichier = ''; }
    var depart = DEPART[fichier] || [];
    var CLE = 'pwaFonctionsOff_' + (location.pathname || '');
    var actifs = [];        // cles en vigueur
    var originaux = {};     // fonctions d'origine, pour pouvoir les rendre si le reglage est leve

    function style() {
        var st = document.getElementById('pwaMasquesStyle');
        if (!st) {
            st = document.createElement('style');
            st.id = 'pwaMasquesStyle';
            (document.head || document.documentElement).appendChild(st);
        }
        var sels = [];
        actifs.forEach(function (k) { if (ELEMENTS[k]) sels = sels.concat(ELEMENTS[k].masque); });
        // prefixe a forte priorite : le masque doit passer devant les regles d'habillage, qui empilent plusieurs id
        var P = 'html:not(#pwa_a):not(#pwa_b):not(#pwa_c):not(#pwa_d):not(#pwa_e):not(#pwa_f) body ';
        st.textContent = sels.length ? sels.map(function (x) { return P + x; }).join(',') + '{display:none!important;}' : '';
        return sels;
    }

    function neutraliser() {
        Object.keys(ELEMENTS).forEach(function (k) {
            var off = actifs.indexOf(k) !== -1;
            ELEMENTS[k].fonctions.forEach(function (f) {
                try {
                    var cur = window[f];
                    if (off) {
                        if (typeof cur === 'function' && !cur._pwaNeutre) { originaux[f] = cur; var vide = function () {}; vide._pwaNeutre = true; window[f] = vide; }
                    } else if (cur && cur._pwaNeutre && originaux[f]) {
                        window[f] = originaux[f];
                    }
                } catch (e) {}
            });
        });
    }

    function appliquer(liste) {
        actifs = (Array.isArray(liste) ? liste : []).filter(function (k) { return !!ELEMENTS[k]; });
        style();
        neutraliser();
        window._pwaElementsDesactives = actifs.slice();
    }

    // un bouton masque ne doit rien declencher non plus (clic programme, raccourci)
    document.addEventListener('click', function (e) {
        if (!actifs.length) return;
        var sels = [];
        actifs.forEach(function (k) { sels = sels.concat(ELEMENTS[k].masque.filter(function (x) { return x.indexOf(':has(') === -1; })); });
        var t = e.target;
        try { if (sels.length && t && t.closest && t.closest(sels.join(','))) { e.preventDefault(); e.stopImmediatePropagation(); } } catch (err) {}
    }, true);

    // 1. tout de suite : le dernier reglage connu sur cet appareil
    try { var mem = localStorage.getItem(CLE); appliquer(mem === null ? depart : JSON.parse(mem)); } catch (e) { appliquer(depart); }

    // 2. puis le reglage a jour de l'administration (ligne de la carte, retrouvee par son adresse)
    function lire(essai) {
        if (!window.SUPABASE_URL || !window.SUPABASE_KEY || !window.fetch) {
            if ((essai || 0) < 40) setTimeout(function () { lire((essai || 0) + 1); }, 500);
            return;
        }
        var adresse = location.origin + location.pathname;
        fetch(window.SUPABASE_URL + '/rest/v1/cartes?select=default_state&url_github=eq.' + encodeURIComponent(adresse), {
            headers: { 'apikey': window.SUPABASE_KEY, 'Authorization': 'Bearer ' + window.SUPABASE_KEY }
        }).then(function (r) { return r.ok ? r.json() : null; }).then(function (rows) {
            if (!rows) return;                       // erreur reseau ou serveur : on garde le reglage memorise
            var st = (rows[0] && rows[0].default_state) || {};
            // cle absente = l'administration n'a rien enregistre : reglage de depart ; cle presente, meme vide : elle fait foi
            var liste = Array.isArray(st.fonctions_off) ? st.fonctions_off : depart;
            try { localStorage.setItem(CLE, JSON.stringify(liste)); } catch (e) {}
            appliquer(liste);
        }).catch(function () {});
    }
    lire(0);
    // la carte definit certaines fonctions tard : on repasse une fois la page chargee
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', neutraliser);
    window.addEventListener('load', function () { neutraliser(); setTimeout(neutraliser, 3000); });
})();

// =====================================================================
// pwaPactols : thesaurus PACTOLS (Frantiq) dans les etiquettes d'un element (2026-12-05).
// Sous le champ des etiquettes (nouvel element et edition) :
//  - recherche guidee : a partir de trois lettres, les termes du thesaurus sont proposes ;
//  - termes reconnus : ceux que l'on retrouve tels quels dans le nom ou la description sont
//    suggeres, jamais ajoutes d'office.
// Le terme retenu devient une etiquette ordinaire (son libelle). En ligne seulement.
// Service interroge : https://pactols.frantiq.fr (acces public, sans identifiant).
// =====================================================================
(function pwaPactols() {
    if (window._pwaPactols) return;
    window._pwaPactols = true;
    var API = 'https://pactols.frantiq.fr/openapi/v1/concept/TH_1/autocomplete/';
    var FORMS = {
        drawTagInput: { nom: 'drawName', desc: 'drawDescription', ajoute: function (inp) { if (typeof window.addDrawTag === 'function') window.addDrawTag(); } },
        cfEditTagInput: { nom: 'editCustomName', desc: 'editCustomDescription', ajoute: function (inp) { var b = document.getElementById('cfEditTagAddBtn'); if (b) b.click(); } }
    };
    var cache = {}, minuterie = null, minuterieR = null, tour = 0;

    function style() {
        if (document.getElementById('pwaPactolsStyle')) return;
        var st = document.createElement('style');
        st.id = 'pwaPactolsStyle';
        var P = 'font-family:var(--sans,Archivo,Segoe UI,sans-serif);';
        st.textContent =
            '.pwaPactols{margin:6px 0 2px 0;' + P + '}' +
            '.pwaPactols .pwaPcTitre{font-size:11px;line-height:1.3;color:#8a7f76;margin:6px 0 3px 0;}' +
            '.pwaPactols .pwaPcListe{border:1px solid #aeb4b2;border-radius:4px;background:#fff;max-height:190px;overflow-y:auto;}' +
            '.pwaPactols .pwaPcLigne{display:block;width:100%;box-sizing:border-box;text-align:left;background:none;border:0;border-bottom:1px solid #e0e4e3;padding:7px 9px;cursor:pointer;' + P + '}' +
            '.pwaPactols .pwaPcLigne:last-child{border-bottom:0;}' +
            '.pwaPactols .pwaPcLigne:hover,.pwaPactols .pwaPcLigne:focus{background:#eceeec;outline:none;}' +
            '.pwaPactols .pwaPcNom{display:block;font-size:13px;line-height:1.3;color:#262330;font-weight:500;}' +
            '.pwaPactols .pwaPcDef{display:block;font-size:11px;line-height:1.35;color:#8a7f76;margin-top:1px;}' +
            '.pwaPactols .pwaPcPuces{display:flex;flex-wrap:wrap;gap:5px;}' +
            '.pwaPactols .pwaPcPuce{background:#fff;border:1px solid #aeb4b2;border-radius:12px;padding:3px 10px;font-size:12px;line-height:1.3;color:#262330;cursor:pointer;' + P + '}' +
            '.pwaPactols .pwaPcPuce:hover{background:#eceeec;}';
        document.head.appendChild(st);
    }

    function texteNu(h) { var d = document.createElement('div'); d.innerHTML = h || ''; return (d.textContent || '').replace(/\s+/g, ' ').trim(); }
    // sans accents ni ponctuation, chaque mot ramene au singulier simple (s ou x final retire)
    function plat1(t) { return sansAccent(t).replace(/[^a-z0-9]+/g, ' ').trim().split(' ').map(function (m) { return m.length > 3 ? m.replace(/[sx]$/, '') : m; }).join(' '); }
    function sansAccent(t) { return (t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); }

    function cherche(mot) {
        var cle = mot.toLowerCase();
        if (cache[cle]) return Promise.resolve(cache[cle]);
        if (navigator.onLine === false) return Promise.resolve([]);
        return fetch(API + encodeURIComponent(mot) + '?lang=fr&full=true')
            .then(function (r) { return r.ok ? r.json() : []; })
            .then(function (j) {
                var vus = {}, out = [];
                (Array.isArray(j) ? j : []).forEach(function (c) {
                    var lab = (c && c.label || '').trim();
                    if (!lab || vus[lab.toLowerCase()]) return;
                    vus[lab.toLowerCase()] = 1;
                    out.push({ label: lab, def: texteNu(c.definition), uri: c.uri || '', id: c.identifier || '' });
                });
                cache[cle] = out;
                return out;
            })
            .catch(function () { return []; });
    }

    // Le bloc PACTOLS d'un champ d'etiquettes, cree a la demande sous la rangee du champ.
    function bloc(inp) {
        var hote = inp.parentElement, suiv = hote ? hote.nextElementSibling : null;
        if (suiv && suiv.classList && suiv.classList.contains('pwaPactols')) return suiv;
        if (!hote || !hote.parentElement) return null;
        style();
        var b = document.createElement('div');
        b.className = 'pwaPactols';
        b.innerHTML = '<div class="pwaPcProp"></div><div class="pwaPcRec"></div>';
        hote.parentElement.insertBefore(b, hote.nextSibling);
        return b;
    }

    // Termes PACTOLS deja retenus sur cet appareil : libelle -> identifiant permanent. Sert a ranger,
    // a l'enregistrement, l'identifiant de chaque etiquette qui vient du thesaurus (colonne "pactols").
    function dico() { try { return JSON.parse(localStorage.getItem('pwaPactolsDico') || '{}') || {}; } catch (e) { return {}; } }
    function noteTerme(c) {
        if (!c || !c.label || !c.uri) return;
        var d = dico();
        d[c.label.toLowerCase()] = { label: c.label, uri: c.uri, id: c.id || '' };
        try { localStorage.setItem('pwaPactolsDico', JSON.stringify(d)); } catch (e) {}
    }
    // Liste a enregistrer pour un element : ses etiquettes connues du thesaurus (dictionnaire de
    // l'appareil, ou identifiants deja ranges sur l'element).
    function termesPour(labels, deja) {
        var d = dico(), vus = {}, out = [];
        (deja || []).forEach(function (x) { if (x && x.label) d[String(x.label).toLowerCase()] = d[String(x.label).toLowerCase()] || x; });
        (labels || []).forEach(function (l) {
            var k = String(l || '').trim().toLowerCase();
            if (!k || vus[k] || !d[k]) return;
            vus[k] = 1; out.push({ label: d[k].label, uri: d[k].uri, id: d[k].id || '' });
        });
        return out;
    }
    function rangePactols(id, liste, avant) {
        if (id == null || navigator.onLine === false) return;
        if (!liste.length && !(avant && avant.length)) return;          // rien a ecrire, rien a effacer
        if (JSON.stringify(liste) === JSON.stringify(avant || [])) return;
        var url, cle;
        try { url = SUPABASE_URL; cle = SUPABASE_KEY; } catch (e) { return; }
        fetch(url + '/rest/v1/custom_features?id=eq.' + encodeURIComponent(id), {
            method: 'PATCH',
            headers: { 'apikey': cle, 'Authorization': 'Bearer ' + cle, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
            body: JSON.stringify({ pactols: liste.length ? liste : null })
        }).then(function (r) {
            if (!r.ok) return;
            try { var cf = customFeaturesData.find(function (x) { return String(x.id) === String(id); }); if (cf) cf.pactols = liste.length ? liste : null; } catch (e) {}
        }).catch(function () {});
    }
    function etiquettesEdition() {
        return [].map.call(document.querySelectorAll('#cfEditTagsList .user-category-tag'), function (ch) {
            return (ch.firstChild && ch.firstChild.nodeType === 3 ? ch.firstChild.textContent : ch.textContent.replace('×', '')).trim();
        });
    }
    // Enregistrement : apres celui de la carte, les identifiants PACTOLS sont ranges a part.
    function brancheEnregistrement() {
        if (typeof window.saveEditCustomFeature === 'function' && !window.saveEditCustomFeature._pactols) {
            var oE = window.saveEditCustomFeature;
            var nE = async function () {
                var f = null, labels = [];
                try { f = (typeof currentEditCustomFeature !== 'undefined') ? currentEditCustomFeature : null; labels = etiquettesEdition(); } catch (e) {}
                var r = await oE.apply(this, arguments);
                try { if (f) rangePactols(f.id, termesPour(labels, f.pactols), f.pactols); } catch (e2) {}
                return r;
            };
            nE._pactols = true;
            window.saveEditCustomFeature = nE;
        }
        if (typeof window.saveDrawnFeatures === 'function' && !window.saveDrawnFeatures._pactols) {
            var oD = window.saveDrawnFeatures;
            var nD = async function () {
                var labels = [], avant = {};
                try { labels = (typeof currentDrawTags !== 'undefined' ? currentDrawTags : []).slice(); customFeaturesData.forEach(function (x) { avant[x.id] = 1; }); } catch (e) {}
                var r = await oD.apply(this, arguments);
                var liste = termesPour(labels, null);
                if (liste.length) {
                    var essai = 0;
                    var cherche2 = function () {
                        var neufs = [];
                        try { neufs = customFeaturesData.filter(function (x) { return !avant[x.id]; }); } catch (e3) {}
                        if (neufs.length) { neufs.forEach(function (x) { rangePactols(x.id, liste, x.pactols); }); return; }
                        if (++essai < 6) setTimeout(cherche2, 1500);
                    };
                    cherche2();
                }
                return r;
            };
            nD._pactols = true;
            window.saveDrawnFeatures = nD;
        }
    }
    setTimeout(brancheEnregistrement, 4000);
    setTimeout(brancheEnregistrement, 9000);

    function retient(inp, label, terme) {
        var f = FORMS[inp.id];
        if (!f) return;
        noteTerme(terme);
        inp.value = label;
        f.ajoute(inp);
        var b = bloc(inp);
        if (b) b.querySelector('.pwaPcProp').innerHTML = '';
    }

    function propose(inp) {
        var b = bloc(inp), q = (inp.value || '').trim();
        if (!b) return;
        var zone = b.querySelector('.pwaPcProp');
        if (q.length < 3) { zone.innerHTML = ''; return; }
        var moi = ++tour;
        cherche(q).then(function (res) {
            if (moi !== tour || (inp.value || '').trim() !== q) return;
            zone.innerHTML = '';
            if (!res.length) return;
            var t = document.createElement('div'); t.className = 'pwaPcTitre'; t.textContent = 'Termes du thésaurus PACTOLS';
            var l = document.createElement('div'); l.className = 'pwaPcListe';
            res.slice(0, 8).forEach(function (c) {
                var li = document.createElement('button');
                li.type = 'button'; li.className = 'pwaPcLigne'; li.title = c.uri;
                var n = document.createElement('span'); n.className = 'pwaPcNom'; n.textContent = c.label; li.appendChild(n);
                if (c.def) { var d = document.createElement('span'); d.className = 'pwaPcDef'; d.textContent = c.def.length > 110 ? c.def.slice(0, 108) + '…' : c.def; li.appendChild(d); }
                li.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); retient(inp, c.label, c); });
                l.appendChild(li);
            });
            zone.appendChild(t); zone.appendChild(l);
        });
    }

    // Termes reconnus dans le nom et la description : un terme n'est suggere que si son libelle
    // entier s'y retrouve (mot ou groupe de mots), singulier ou pluriel simple.
    function reconnait(inp) {
        var f = FORMS[inp.id], b = bloc(inp);
        if (!f || !b) return;
        var zone = b.querySelector('.pwaPcRec');
        var n = document.getElementById(f.nom), d = document.getElementById(f.desc);
        var texte = ((n ? n.value : '') + ' ' + (d ? d.value : '')).trim();
        if (texte.length < 4 || navigator.onLine === false) { zone.innerHTML = ''; return; }
        var plat = ' ' + plat1(texte) + ' ';
        var mots = {}, liste = [];
        plat.trim().split(' ').forEach(function (m) {
            if (m.length < 5 || mots[m]) return;
            mots[m] = 1; liste.push(m);
        });
        liste = liste.slice(0, 6);
        if (!liste.length) { zone.innerHTML = ''; return; }
        Promise.all(liste.map(cherche)).then(function (lots) {
            var vus = {}, trouves = [];
            lots.forEach(function (lot) {
                lot.forEach(function (c) {
                    var lp = plat1(c.label);
                    if (lp.length < 4 || vus[lp]) return;
                    if (plat.indexOf(' ' + lp + ' ') !== -1) { vus[lp] = 1; trouves.push(c); }
                });
            });
            // le plus precis d'abord (libelles les plus longs)
            trouves.sort(function (a, c) { return c.label.length - a.label.length; });
            zone.innerHTML = '';
            if (!trouves.length) return;
            var t = document.createElement('div'); t.className = 'pwaPcTitre'; t.textContent = 'Termes PACTOLS reconnus dans le texte';
            var p = document.createElement('div'); p.className = 'pwaPcPuces';
            trouves.slice(0, 6).forEach(function (c) {
                var pu = document.createElement('button');
                pu.type = 'button'; pu.className = 'pwaPcPuce'; pu.textContent = '+ ' + c.label; pu.title = c.def || c.uri;
                pu.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); retient(inp, c.label, c); pu.remove(); });
                p.appendChild(pu);
            });
            zone.appendChild(t); zone.appendChild(p);
        });
    }

    document.addEventListener('input', function (e) {
        var c = e.target;
        if (!c || !c.id) return;
        if (FORMS[c.id]) {
            clearTimeout(minuterie);
            minuterie = setTimeout(function () { propose(c); }, 320);
            return;
        }
        Object.keys(FORMS).forEach(function (k) {
            if (FORMS[k].nom !== c.id && FORMS[k].desc !== c.id) return;
            var inp = document.getElementById(k);
            if (!inp) return;
            clearTimeout(minuterieR);
            minuterieR = setTimeout(function () { reconnait(inp); }, 900);
        });
    }, true);
    // a l'ouverture d'un formulaire deja rempli (edition), les termes reconnus sont cherches
    // quand le champ des etiquettes recoit le curseur
    document.addEventListener('focusin', function (e) {
        var c = e.target;
        if (c && c.id && FORMS[c.id]) reconnait(c);
    }, true);
})();

// =====================================================================
// pwaIntervisBouton : bouton "Intervisibilité" dans l'onglet Sélection (2026-12-06).
// Un seul bouton, au gabarit des autres actions rapides ; le calcul et la fenetre sont dans
// window._pwaIntervis (pwa-ui.js, avec le champ de visibilite).
// =====================================================================
(function pwaIntervisBouton() {
    if (window._pwaIntervisBouton) return;
    window._pwaIntervisBouton = true;
    function pose() {
        var barre = document.getElementById('selectionQuickActions');
        if (!barre) { setTimeout(pose, 900); return; }
        if (document.getElementById('pwaBtnIntervis')) return;
        var b = document.createElement('button');
        b.className = 'quick-btn'; b.id = 'pwaBtnIntervis'; b.type = 'button';
        b.title = 'Quels éléments de la sélection se voient entre eux';
        b.textContent = 'Intervisibilité';
        b.addEventListener('click', function (e) { e.preventDefault(); if (typeof window._pwaIntervis === 'function') window._pwaIntervis(); });
        var avant = document.getElementById('btnMultiSelect');
        if (avant && avant.parentNode === barre) barre.insertBefore(b, avant); else barre.appendChild(b);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(pose, 900); });
    else setTimeout(pose, 900);
    // la carte reconstruit parfois cette barre : le bouton est repose s'il a disparu
    setInterval(function () { if (document.getElementById('selectionQuickActions') && !document.getElementById('pwaBtnIntervis')) pose(); }, 1500);
})();

// =====================================================================
// pwaCorrigeModifier : le bouton "Modifier" de la fenetre de resume ne faisait rien (2026-12-06).
// La carte fermait la fenetre (ce qui oublie l'element affiche) AVANT d'ouvrir l'edition avec cet
// element, donc avec rien. On retient l'element d'abord. Defaut present depuis l'origine.
// =====================================================================
(function pwaCorrigeModifier() {
    if (window._pwaCorrigeModifier) return;
    window._pwaCorrigeModifier = true;
    function pose() {
        if (typeof window.detailEditFeature !== 'function' || typeof window.openEditCustomModal !== 'function') { setTimeout(pose, 900); return; }
        window.detailEditFeature = function () {
            var f = null;
            try { f = (typeof currentDetailFeature !== 'undefined') ? currentDetailFeature : null; } catch (e) { f = null; }
            if (!f) return;
            try { if (typeof window.closeDetailModal === 'function') window.closeDetailModal(); } catch (e2) {}
            window.openEditCustomModal(f);
        };
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(pose, 900); });
    else setTimeout(pose, 900);
})();

// =====================================================================
// pwaUneFenetreEnBas : sur telephone, le panneau des rasters, la fiche et la fenetre de resume
// occupent le meme bas d'ecran et se recouvraient (2026-12-06). Regle : la derniere fenetre ouverte
// reste seule. Ouvrir la fiche ou le resume ferme les rasters ; ouvrir les rasters ferme la fiche
// et le resume.
// =====================================================================
(function pwaUneFenetreEnBas() {
    if (window._pwaUneFenetreEnBas) return;
    window._pwaUneFenetreEnBas = true;
    var etroit = window.matchMedia ? window.matchMedia('(max-width: 768px)') : null;
    function petit() { return !etroit || etroit.matches; }
    function fermeRasters() {
        var r = document.getElementById('rasterMgrModal');
        if (!r) return;
        var x = document.getElementById('rasterMgrClose');
        if (x) x.click();
        r = document.getElementById('rasterMgrModal');
        if (r) r.remove();
    }
    function ficheOuverte() { var p = document.getElementById('modernDetailPanel'); return !!(p && p.classList.contains('open')); }
    function resumeOuvert() { var m = document.getElementById('detailCustomModal'); return !!(m && m.classList.contains('active')); }
    function demarre() {
        var pan = document.getElementById('modernDetailPanel'), mod = document.getElementById('detailCustomModal');
        if (!pan || !mod || !document.body) { setTimeout(demarre, 900); return; }
        var avantF = ficheOuverte(), avantR = resumeOuvert();
        try {
            var surClasse = function () {
                var f = ficheOuverte(), r = resumeOuvert();
                // une fiche ou un resume vient de s'ouvrir : les rasters cedent la place
                if (petit() && ((f && !avantF) || (r && !avantR))) fermeRasters();
                avantF = f; avantR = r;
            };
            new MutationObserver(surClasse).observe(pan, { attributes: true, attributeFilter: ['class'] });
            new MutationObserver(surClasse).observe(mod, { attributes: true, attributeFilter: ['class'] });
            // le panneau des rasters vient de s'ouvrir : la fiche et le resume cedent la place.
            // (il n'est pas toujours pose dans le body : on surveille sa presence, pas son insertion)
            var avantRas = !!document.getElementById('rasterMgrModal');
            setInterval(function () {
                var ras = !!document.getElementById('rasterMgrModal');
                if (ras && !avantRas && petit()) {
                    try { if (resumeOuvert() && typeof window.closeDetailModal === 'function') window.closeDetailModal(); } catch (e) {}
                    try { if (ficheOuverte() && typeof window.closeModernDetail === 'function') window.closeModernDetail(); } catch (e2) {}
                    avantF = ficheOuverte(); avantR = resumeOuvert();
                }
                avantRas = ras;
            }, 300);
        } catch (e3) {}
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(demarre, 900); });
    else setTimeout(demarre, 900);
})();

// =====================================================================
// pwaCalquesGarde : le bouton des calques est masque par la carte tant que le body porte la
// classe "panel-is-expanded" (panneau agrandi). Cette classe restait parfois posee alors que le
// panneau n'etait plus a l'ecran : le bouton des calques avait disparu (signale le 2026-12-06).
// Garde : si la classe est la mais que le panneau n'est pas reellement ouvert en grand pendant
// deux controles de suite, l'etat "agrandi" est remis a zero.
// =====================================================================
(function pwaCalquesGarde() {
    if (window._pwaCalquesGarde) return;
    window._pwaCalquesGarde = true;
    var suite = 0;
    setInterval(function () {
        var b = document.body, sc = document.getElementById('searchContainer');
        if (!b || !sc || !b.classList.contains('panel-is-expanded')) { suite = 0; return; }
        var cs = getComputedStyle(sc), r = sc.getBoundingClientRect();
        var enGrand = cs.display !== 'none' && cs.visibility !== 'hidden' && !sc.classList.contains('collapsed')
            && r.height > window.innerHeight * 0.6 && r.top < window.innerHeight * 0.4 && r.bottom > window.innerHeight * 0.5;
        if (enGrand) { suite = 0; return; }
        if (++suite < 2) return;
        suite = 0;
        b.classList.remove('panel-is-expanded');
        sc.classList.remove('panel-expanded');
        var bt = document.getElementById('btnExpandPanel');
        if (bt) bt.title = 'Agrandir le panneau';
    }, 1200);
})();
