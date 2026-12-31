package de.farsightcda.voxpane

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager.Authenticators
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import com.yubico.yubikit.fido.client.PinRequiredClientError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private const val FLAGS = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
private fun ByteArray.encoded() = Base64.encodeToString(this, FLAGS)
private fun String.decoded() = Base64.decode(this, FLAGS)
private fun json(vararg entries: Pair<String, Any>) = JSONObject(mapOf(*entries))
private fun cipher() = Cipher.getInstance("AES/GCM/NoPadding")
private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
internal class StorageError(message: String) : Exception(message)

// Only encrypted records and public profile labels persist. The device unlock
// protects their keys. The Rust bridge consumes the unlocked token; no credential is returned to the WebView.
internal class ConnectionVault(private val host: MainActivity) {
    private val prefs = host.getSharedPreferences("voxpane", Context.MODE_PRIVATE)

    init {
        // Passkeys and YubiKeys protected these. Their users log in again.
        for (id in ids()) if (!record(id).has("alias")) prefs.edit().remove("profile:$id").apply()
    }

    private suspend fun authenticate(operation: Cipher, title: String): Cipher = suspendCancellableCoroutine { continuation ->
        val prompt = BiometricPrompt(host, ContextCompat.getMainExecutor(host),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    if (continuation.isActive) continuation.resume(requireNotNull(result.cryptoObject?.cipher))
                }
                override fun onAuthenticationError(code: Int, message: CharSequence) {
                    if (continuation.isActive) continuation.resumeWithException(StorageError(message.toString()))
                }
            })
        val builder = BiometricPrompt.PromptInfo.Builder().setTitle(title)
        if (Build.VERSION.SDK_INT >= 30) {
            builder.setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
        } else {
            builder.setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG).setNegativeButtonText("Cancel")
        }
        continuation.invokeOnCancellation { prompt.cancelAuthentication() }
        prompt.authenticate(builder.build(), BiometricPrompt.CryptoObject(operation))
    }

    private fun createKey(alias: String): SecretKey {
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).setUserAuthenticationRequired(true)
        if (Build.VERSION.SDK_INT >= 30) {
            spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
        }
        return KeyGenerator.getInstance("AES", "AndroidKeyStore").apply { init(spec.build()) }.generateKey()
    }

    private fun record(id: String) = JSONObject(requireNotNull(prefs.getString("profile:$id", null)))
    private fun aad(record: JSONObject) = "voxpane:1:${record.getString("id")}:device".toByteArray()

    private suspend fun operation(record: JSONObject, encrypt: Boolean): Cipher {
        val key = if (encrypt) createKey(record.getString("alias"))
        else keystore().getKey(record.getString("alias"), null) as SecretKey
        val operation = cipher()
        if (encrypt) operation.init(Cipher.ENCRYPT_MODE, key)
        else operation.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, record.getString("iv").decoded()))
        val authorized = authenticate(operation, if (encrypt) "Save your login" else "Unlock Voxpane")
        authorized.updateAAD(aad(record))
        if (encrypt) record.put("iv", authorized.iv.encoded())
        return authorized
    }

    private fun erase(alias: String) {
        if (alias.isNotEmpty()) runCatching { keystore().deleteEntry(alias) }
    }

    private fun label(name: String, data: JSONObject) = name.trim().take(64).ifEmpty { data.getString("server") }

    private suspend fun save(id: String, name: String, data: JSONObject) {
        val old = if (id in ids()) record(id).getString("alias") else ""
        val next = json("id" to id, "alias" to "voxpane.${UUID.randomUUID()}",
            "name" to label(name, data), "server" to data.getString("server"))
        try {
            val encrypt = operation(next, true)
            val plain = data.put("id", id).put("name", next.getString("name")).toString().toByteArray()
            try {
                next.put("data", encrypt.doFinal(plain).encoded())
            } finally { plain.fill(0) }
            check(prefs.edit().putString("profile:$id", next.toString()).commit())
        } catch (e: Exception) {
            erase(next.getString("alias"))
            throw e
        }
        erase(old)
    }

    private suspend fun open(id: String): JSONObject {
        val stored = record(id)
        check(stored.getString("id") == id)
        val plain = operation(stored, false).doFinal(stored.getString("data").decoded())
        return try {
            JSONObject(String(plain)).also {
                check(it.getString("server") == stored.getString("server"))
                it.put("name", stored.getString("name"))
            }
        } finally { plain.fill(0) }
    }

    private fun ids() = prefs.all.keys.filter { it.startsWith("profile:") }.map { it.removePrefix("profile:") }
    private fun list(): JSONObject {
        val profiles = JSONArray()
        for (profile in ids().map(::record)) {
            profiles.put(json("id" to profile.getString("id"),
                "server" to profile.getString("server"), "name" to profile.getString("name")))
        }
        return json("profiles" to profiles)
    }

    suspend fun execute(args: JSONObject): JSONObject {
        val id = args.optString("id")
        return when (args.getString("action")) {
            "list" -> list().put("selected", prefs.getString("last", null))
            "pair" -> {
                val data = json("server" to args.getString("server"), "token" to args.getString("token"))
                try {
                    save(id, args.optString("name"), data)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // Nothing changed, also not a connection that was saved before.
                    throw StorageError("Not logged in, because the login wasn’t saved. ${failure(e)}")
                }
                prefs.edit().putString("last", id).apply()
                list()
            }
            "open" -> {
                val selected = id.ifEmpty {
                    val last = prefs.getString("last", null)
                    when {
                        last != null && last in ids() -> last
                        else -> ids().firstOrNull() ?: return JSONObject()
                    }
                }
                val data = open(selected)
                prefs.edit().putString("last", selected).apply()
                list().put("connection", data)
            }
            "rename" -> {
                val saved = record(id)
                saved.put("name", label(args.getString("name"), saved))
                check(prefs.edit().putString("profile:$id", saved.toString()).commit())
                list()
            }
            "remove" -> {
                val alias = record(id).getString("alias")
                check(prefs.edit().remove("profile:$id").commit())
                erase(alias)
                list()
            }
            else -> error("Unknown operation")
        }
    }

    /** Signs with a security key what Gatepane wants to confirm. */
    suspend fun sign(wanted: JSONObject): JSONObject {
        val title = wanted.getString("reason")
        if (!wanted.getBoolean("pin")) try {
            return withSecurityKey(host, null) { it.sign(wanted) }
        } catch (_: PinRequiredClientError) {
            // This key is set up to always ask for it.
        }
        return withSecurityKey(host, title) { it.sign(wanted) }
    }

    fun failure(e: Exception) = when (e) {
        is StorageError -> e.message ?: "Unlock cancelled."
        else -> "Could not unlock or save. Check the screen lock."
    }
}
