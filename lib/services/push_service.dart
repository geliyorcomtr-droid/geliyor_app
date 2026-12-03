import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:geliyor_app/data/firestore_collections.dart';
import 'package:geliyor_app/firebase_options.dart';
import 'package:geliyor_app/services/device_session.dart';
import 'package:geliyor_app/state/notifications_store.dart';

@pragma('vm:entry-point')
Future<void> firebaseMessagingBackgroundHandler(RemoteMessage message) async {
  await Firebase.initializeApp(options: DefaultFirebaseOptions.currentPlatform);
}

class PushService {
  PushService._();

  static final PushService instance = PushService._();

  StreamSubscription<String>? _tokenSub;
  bool _started = false;

  Future<void> start() async {
    if (_started) return;
    _started = true;
    if (!kIsWeb) {
      try {
        FirebaseMessaging.onBackgroundMessage(firebaseMessagingBackgroundHandler);
      } catch (_) {}
      await FirebaseMessaging.instance
          .setForegroundNotificationPresentationOptions(
            alert: true,
            badge: true,
            sound: true,
          );
    }
    FirebaseAuth.instance.authStateChanges().listen((user) {
      unawaited(syncForUser(user?.uid));
    });
  }

  Future<void> syncForUser(String? uid) async {
    NotificationsStore.instance.bind(uid);
    await _tokenSub?.cancel();
    _tokenSub = null;
    if (uid == null) return;

    final messaging = FirebaseMessaging.instance;
    final settings = await messaging.requestPermission(
      alert: true,
      badge: true,
      sound: true,
      announcement: true,
      carPlay: false,
      criticalAlert: false,
      provisional: false,
    );
    if (settings.authorizationStatus == AuthorizationStatus.denied) {
      debugPrint('FCM: bildirim izni reddedildi.');
      return;
    }

    // Android 13+: sistem bildirimi izni yoksa kilit ekranına düşmez.
    try {
      await messaging.setAutoInitEnabled(true);
    } catch (_) {}

    _tokenSub = messaging.onTokenRefresh.listen((value) {
      unawaited(_saveToken(uid, value));
    });

    try {
      if (!kIsWeb && defaultTargetPlatform == TargetPlatform.iOS) {
        final ready = await _waitForApnsToken(messaging);
        if (!ready) {
          debugPrint('FCM: APNs token yok, iOS push kaydı ertelendi.');
          return;
        }
      }
      final token = await messaging.getToken();
      if (token != null && token.isNotEmpty) {
        await _saveToken(uid, token);
        debugPrint(
          'FCM: token kaydedildi (${defaultTargetPlatform.name}, '
          'auth=${settings.authorizationStatus})',
        );
      } else {
        debugPrint('FCM: boş token.');
      }
    } catch (error) {
      debugPrint('FCM token alınamadı: $error');
    }
  }

  Future<bool> _waitForApnsToken(FirebaseMessaging messaging) async {
    for (var i = 0; i < 20; i++) {
      try {
        final apns = await messaging.getAPNSToken();
        if (apns != null && apns.isNotEmpty) return true;
      } catch (error) {
        debugPrint('FCM APNs bekleniyor: $error');
      }
      await Future<void>.delayed(Duration(milliseconds: 300 + (i * 150)));
    }
    return false;
  }

  Future<void> _saveToken(String uid, String token) async {
    try {
      final tokenId = token.replaceAll('/', '_');
      final deviceId = await DeviceSession.deviceId();
      await FirebaseFirestore.instance
          .collection(FirestoreCollections.users)
          .doc(uid)
          .collection('fcm_tokens')
          .doc(tokenId)
          .set({
            FcmTokenFields.token: token,
            FcmTokenFields.platform: defaultTargetPlatform.name,
            FcmTokenFields.deviceId: deviceId,
            FcmTokenFields.updatedAt: FieldValue.serverTimestamp(),
          }, SetOptions(merge: true));
    } catch (error) {
      debugPrint('FCM token kaydedilemedi: $error');
    }
  }
}
