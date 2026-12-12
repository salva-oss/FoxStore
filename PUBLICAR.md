# Publicar FoxStore — pasos que solo puede hacer el dueño en GitHub

La integración de Muse no puede crear Releases, activar Pages, renombrar repos ni subir workflows (GitHub responde 403). Todo lo demás ya está publicado.

## 1. Release v5.0.0 con instaladores
En https://github.com/salva-oss/NovaStore/releases → Draft a new release → Tag `v5.0.0`, título `FoxStore v5.0.0`, pega el texto de `RELEASE-v5.0.0.md` y adjunta: `FoxStore.apk`, `FoxStore_4.9.0_amd64.deb`, `FoxStore-4.9.0-1.x86_64.rpm`. Publish release.

## 2. PWA con GitHub Pages
En el repo público → Settings → Pages → Source: Deploy from a branch → Branch `main`, carpeta `/ (root)` → Save. La PWA quedará en https://salva-oss.github.io/NovaStore/

## 3. Instaladores Windows/Mac/Linux
En el repo privado `salva-oss/Nova-Store` crea `.github/workflows/build-desktop.yml` pegando el contenido de `build-desktop.yml.txt` de este repo, crea el secreto `RELEASE_TOKEN` (escritura solo en el repo público) y ejecuta el workflow a mano con versión `v5.0.0`. Creará una Release en borrador con .exe/.msi, .dmg y AppImage/.deb/.rpm.

## 4. Renombrar repos a FoxStore
Settings → General → Repository name. Primero el privado `Nova-Store` → `FoxStore-codigo` (o el nombre que prefieras) y luego el público `NovaStore` → `FoxStore`.
Riesgo exacto: la app instalada lee la config y busca actualizaciones en `salva-oss/NovaStore`. GitHub redirige las URLs antiguas al renombrar, así que seguirá funcionando mientras nadie cree otro repo llamado NovaStore; en la siguiente versión de la app actualizaremos el código a `salva-oss/FoxStore`. La identidad interna (`com.novastore.app`) y la firma permanente no cambian.
