idf_component_register(SRCS "main.c" INCLUDE_DIRS "." REQUIRES bt nvs_flash esp_driver_gpio esp_timer)
if(SELECT_KEYBOARD)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE SELECT_KEYBOARD=1)
endif()
