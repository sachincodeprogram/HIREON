# Add project specific ProGuard rules here.
# By default, the flags in this file are appended to flags specified
# in /usr/local/Cellar/android-sdk/24.3.3/tools/proguard/proguard-android.txt
# You can edit the include path and order by changing the proguardFiles
# directive in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# Add any project specific keep options here:

# Rider duty service (com.hireon.duty.DutyLocationService) Firebase ID token
# reflection se leta hai — minify on ho to bhi ye naam bache rahen.
-keep class com.google.firebase.auth.FirebaseAuth { public *; }
-keep class com.google.firebase.auth.FirebaseUser { public *; }
-keep class com.google.firebase.auth.GetTokenResult { public *; }
