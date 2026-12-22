# HomeWise Android

HomeWise Android wraps the existing web app in an Android WebView and packages the web assets locally. The APK can be installed without a web host. Existing offline account and budgeting flows remain available; server login, Prime verification, cloud sync, and JC require a correctly configured online backend.

Build a debug APK from Windows with Android Studio's JDK and the installed Android SDK:

```powershell
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
.\gradlew.bat --no-daemon assembleDebug
```

The installable output is `app/build/outputs/apk/debug/app-debug.apk`. Debug APKs are signed for direct installation/testing and are not Google Play releases. A production release needs a managed signing key and the service's production API URL.
