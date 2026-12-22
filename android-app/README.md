# HomeWise Android

HomeWise Android wraps the existing web app in an Android WebView and packages the web assets locally. The APK can be installed without a web host. When the backend is unavailable, a new account is stored only on that device. Server sign-in, Prime verification, merit approval, cloud sync, and JC require the production API to be configured and reachable.

Build a debug APK from Windows with Android Studio's JDK and the installed Android SDK:

```powershell
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
.\gradlew.bat --no-daemon assembleDebug
```

The installable output is `app/build/outputs/apk/debug/app-debug.apk`. Debug APKs are signed for direct installation/testing and are not Google Play releases. A production release needs a managed signing key and the service's production API URL.
