import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/material.dart';
import 'package:geliyor_app/admin/admin_auth.dart';
import 'package:geliyor_app/admin/screens/admin_login_screen.dart';
import 'package:geliyor_app/admin/screens/admin_shell.dart';
import 'package:geliyor_app/data/brand_repository.dart';
import 'package:geliyor_app/data/courier_fee_repository.dart';
import 'package:geliyor_app/data/system_feeding_repository.dart';
import 'package:geliyor_app/firebase_options.dart';
import 'package:geliyor_app/theme/app_colors.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await Firebase.initializeApp(options: DefaultFirebaseOptions.currentPlatform);
  try {
    await FirebaseFirestore.instance.enableNetwork();
  } catch (_) {}
  // Firestore rol kontrolü ilk kareyi bloklamasın; aksi halde HTML
  // "Panel açılıyor…" ekranında takılı kalır.
  unawaited(AdminAuth.instance.init());
  BrandRepository.instance.startListening();
  CourierFeeRepository.instance.startListening();
  SystemFeedingRepository.instance.startListening();
  runApp(const GeliyorAdminApp());
}

class GeliyorAdminApp extends StatelessWidget {
  const GeliyorAdminApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'geliyor.tr Admin',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(
          seedColor: AppColors.primary,
          primary: AppColors.primary,
          surface: AppColors.surface,
        ),
        scaffoldBackgroundColor: AppColors.background,
        useMaterial3: true,
      ),
      home: const _AdminGate(),
    );
  }
}

class _AdminGate extends StatelessWidget {
  const _AdminGate();

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: AdminAuth.instance,
      builder: (context, _) {
        final auth = AdminAuth.instance;
        if (!auth.ready) {
          return const Scaffold(
            backgroundColor: AppColors.background,
            body: Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  CircularProgressIndicator(color: AppColors.primary),
                  SizedBox(height: 16),
                  Text(
                    'Oturum kontrol ediliyor…',
                    style: TextStyle(
                      color: AppColors.primary,
                      fontWeight: FontWeight.w700,
                      fontSize: 15,
                    ),
                  ),
                ],
              ),
            ),
          );
        }
        if (auth.isAdmin) {
          return const AdminShell();
        }
        return const AdminLoginScreen();
      },
    );
  }
}
