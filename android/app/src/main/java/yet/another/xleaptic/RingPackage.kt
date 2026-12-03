package yet.another.xleaptic

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

class RingPackage : BaseReactPackage() {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? {
    return if (name == RingControlModule.NAME) RingControlModule(reactContext) else null
  }

  override fun getReactModuleInfoProvider(): ReactModuleInfoProvider = ReactModuleInfoProvider {
    mapOf(
      RingControlModule.NAME to ReactModuleInfo(
        RingControlModule.NAME,
        RingControlModule::class.java.name,
        false,
        false,
        false,
        true,
      ),
    )
  }
}
