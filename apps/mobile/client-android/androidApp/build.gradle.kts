import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.androidApplication)
    alias(libs.plugins.composeCompiler)
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_11
    }
}
dependencies {
    implementation(project(":shared"))

    implementation(libs.androidx.activity.compose)

    implementation(libs.compose.uiToolingPreview)
    debugImplementation(libs.compose.uiTooling)
}

android {
    namespace = "dev.pi_square.mobile"
    compileSdk = libs.versions.android.compileSdk.get().toInt()

    defaultConfig {
        applicationId = "dev.pi_square.mobile"
        minSdk = libs.versions.android.minSdk.get().toInt()
        targetSdk = libs.versions.android.targetSdk.get().toInt()
        versionCode = providers.gradleProperty("piSquareAndroidVersionCode").get().toInt()
        versionName = providers.gradleProperty("piSquareAndroidVersionName").get()
    }
    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
    splits {
        abi {
            // 本地调试包默认不分架构。
            isEnable = providers.gradleProperty("piSquareSplitApks").orElse("false").get().toBooleanStrict()
            reset()
            include(providers.gradleProperty("piSquareAndroidAbi").get())
            isUniversalApk = false
        }
    }
    buildTypes {
        debug {
            // 不沿用机器的共享 debug.keystore；仅构建未签名的开发制品。
            signingConfig = null
        }
        release {
            signingConfig = null
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures {
        compose = true
    }
}

// 未核定独立证书和签名环境前不注册 Release 变体；assemble、bundle 及直接任务均不可产出正式包。
androidComponents {
    beforeVariants(selector().withBuildType("release")) { it.enable = false }
}
